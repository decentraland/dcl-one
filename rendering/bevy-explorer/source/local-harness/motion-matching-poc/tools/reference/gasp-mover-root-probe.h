#pragma once

#include "Animation/AnimClassInterface.h"
#include "Animation/AnimData/IAnimationDataModel.h"
#include "Animation/AnimInstance.h"
#include "Animation/AnimRootMotionProvider.h"
#include "Animation/AnimSequence.h"
#include "Animation/BuiltInAttributeTypes.h"
#include "BlendStack/AnimNode_BlendStack.h"
#include "BoneControllers/AnimNode_OffsetRootBone.h"
#include "BoneControllers/AnimNode_Steering.h"
#include "Components/SkeletalMeshComponent.h"
#include "Dom/JsonObject.h"

namespace GaspRootProbe
{
using FRow = TSharedPtr<FJsonObject>;
using FValues = TArray<TSharedPtr<FJsonValue>>;

inline FValues Rotation(const FQuat& Q)
{
    return {MakeShared<FJsonValueNumber>(Q.X), MakeShared<FJsonValueNumber>(Q.Y),
        MakeShared<FJsonValueNumber>(Q.Z), MakeShared<FJsonValueNumber>(Q.W)};
}

inline FValues Transform(const FTransform& X)
{
    auto Data = GaspMotorProbe::Vector(X.GetTranslation());
    Data.Append(Rotation(X.GetRotation()));
    return Data;
}

inline void CaptureRichCurves()
{
    static bool bCaptured = false;
    if (bCaptured) return;
    bCaptured = true;
    const FString Manifest = FPlatformMisc::GetEnvironmentVariable(TEXT("MM_GASP_CURVE_ASSETS"));
    const FString Destination = FPlatformMisc::GetEnvironmentVariable(TEXT("MM_GASP_RICH_CURVES"));
    if (Manifest.IsEmpty() || Destination.IsEmpty()) return;
    TArray<FString> Assets;
    if (!FFileHelper::LoadFileToStringArray(Assets, *Manifest)) return;
    auto Data = MakeShared<FJsonObject>();
    for (const FString& Path : Assets)
    {
        const auto* Sequence = LoadObject<UAnimSequenceBase>(nullptr, *Path);
        if (!Sequence || !Sequence->GetDataModel()) continue;
        const auto Row = MakeShared<FJsonObject>();
        Row->SetBoolField(TEXT("loop"), Sequence->bLoop);
        const auto Curves = MakeShared<FJsonObject>();
        for (const FFloatCurve& Curve : Sequence->GetDataModel()->GetFloatCurves())
        {
            const FString Name = Curve.GetName().ToString().ToLower();
            if (Name != TEXT("phase") && Name != TEXT("mindynamicplayrate") && Name != TEXT("maxdynamicplayrate") &&
                    Name != TEXT("steeringtargettime") && Name != TEXT("contact_l") && Name != TEXT("contact_r") &&
                    Name != TEXT("disable_additiveleans") &&
                !Name.StartsWith(TEXT("movedata_")) && !Name.StartsWith(TEXT("enable_"))) continue;
            FValues Keys;
            for (const FRichCurveKey& Key : Curve.FloatCurve.GetConstRefOfKeys())
            {
                FValues Fields{MakeShared<FJsonValueNumber>(Key.Time), MakeShared<FJsonValueNumber>(Key.Value),
                    MakeShared<FJsonValueNumber>(Key.InterpMode.GetValue())};
                if (Key.InterpMode == RCIM_Cubic || Key.TangentWeightMode != RCTWM_WeightedNone)
                {
                    Fields.Add(MakeShared<FJsonValueNumber>(Key.ArriveTangent));
                    Fields.Add(MakeShared<FJsonValueNumber>(Key.LeaveTangent));
                    Fields.Add(MakeShared<FJsonValueNumber>(Key.ArriveTangentWeight));
                    Fields.Add(MakeShared<FJsonValueNumber>(Key.LeaveTangentWeight));
                    Fields.Add(MakeShared<FJsonValueNumber>(Key.TangentWeightMode.GetValue()));
                }
                Keys.Add(MakeShared<FJsonValueArray>(MoveTemp(Fields)));
            }
            Curves->SetArrayField(Name, MoveTemp(Keys));
        }
        Row->SetObjectField(TEXT("curves"), Curves);
        Data->SetObjectField(Path, Row);
    }
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    FJsonSerializer::Serialize(Data, Writer);
    FFileHelper::SaveStringToFile(Json, *Destination, FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

inline void Add(FRow Record, USkeletalMeshComponent* Mesh)
{
    CaptureRichCurves();
    auto* Anim = Mesh->GetAnimInstance();
    const IAnimClassInterface* Class = Anim ? IAnimClassInterface::GetFromClass(Anim->GetClass()) : nullptr;
    if (!Class) return;

    auto Probe = MakeShared<FJsonObject>();
    const UE::Anim::FAttributeId RootMotionId(UE::Anim::IAnimRootMotionProvider::AttributeName, FCompactPoseBoneIndex(0));
    if (const auto* Attribute = Mesh->GetCustomAttributes().Find<FTransformAnimationAttribute>(RootMotionId))
        Probe->SetArrayField(TEXT("motionAttribute"), Transform(Attribute->Value));
    FValues OffsetNodes, SteeringNodes, StackNodes;

    for (const FStructProperty* Property : Class->GetAnimNodeProperties())
    {
        const auto* Struct = Property->Struct.Get();
        if (Struct->IsChildOf(FAnimNode_OffsetRootBone::StaticStruct()))
        {
            auto* Node = Property->ContainerPtrToValuePtr<FAnimNode_OffsetRootBone>(Anim);
            auto Row = MakeShared<FJsonObject>();
            Row->SetStringField(TEXT("ref"), Property->GetName());
            FTransform Root;
            Node->GetOffsetRootTransform(Root);
            Row->SetArrayField(TEXT("simulatedWorld"), Transform(Root));
            Row->SetNumberField(TEXT("translationMode"), static_cast<int32>(Node->GetTranslationMode()));
            Row->SetNumberField(TEXT("rotationMode"), static_cast<int32>(Node->GetRotationMode()));
            Row->SetNumberField(TEXT("translationHalfLife"), Node->GetTranslationHalflife());
            Row->SetNumberField(TEXT("rotationHalfLife"), Node->GetRotationHalfLife());
            Row->SetNumberField(TEXT("maxTranslationError"), Node->GetMaxTranslationError());
            Row->SetNumberField(TEXT("maxRotationError"), Node->GetMaxRotationError());
            Row->SetBoolField(TEXT("clampToRotationVelocity"), Node->GetClampToRotationVelocity());
            Row->SetBoolField(TEXT("clampToTranslationVelocity"), Node->GetClampToTranslationVelocity());
            OffsetNodes.Add(MakeShared<FJsonValueObject>(Row));
        }
        else if (Struct->IsChildOf(FAnimNode_Steering::StaticStruct()))
        {
            const auto* Node = Property->ContainerPtrToValuePtr<FAnimNode_Steering>(Anim);
            auto Row = GaspMotorProbe::Properties(Struct, Node);
            Row->SetStringField(TEXT("ref"), Property->GetName());
            Row->SetNumberField(TEXT("alpha"), Node->GetAlpha());
            Row->SetStringField(TEXT("asset"), GetPathNameSafe(Node->CurrentAnimAsset.Get()));
            if (const auto* Sequence = Cast<UAnimSequenceBase>(Node->CurrentAnimAsset.Get()))
            {
                const FAnimExtractContext Context(static_cast<double>(Node->CurrentAnimAssetTime), true,
                    FDeltaTimeRecord(Node->AnimatedTargetTime), Sequence->bLoop);
                Row->SetArrayField(TEXT("rawLookahead"), Transform(Sequence->ExtractRootMotion(Context)));
            }
            SteeringNodes.Add(MakeShared<FJsonValueObject>(Row));
        }
        else if (Struct->IsChildOf(FAnimNode_BlendStack_Standalone::StaticStruct()))
        {
            const auto* Node = Property->ContainerPtrToValuePtr<FAnimNode_BlendStack_Standalone>(Anim);
            FValues Players;
            for (const auto& Player : Node->AnimPlayers)
            {
                const auto* Asset = Player.GetAnimationAsset();
                if (!Asset) continue;
                auto Row = MakeShared<FJsonObject>();
                if (const auto* Sequence = Cast<UAnimSequenceBase>(Asset))
                {
                    const float Step = Record->GetNumberField(TEXT("dt")) * Player.GetPlayRate();
                    const double Start = Player.GetCurrentAssetTime() - Step;
                    const FAnimExtractContext Context(Start, true, FDeltaTimeRecord(Step), Player.IsLooping());
                    Row->SetArrayField(TEXT("unsteeredNominalStep"), Transform(Sequence->ExtractRootMotion(Context)));
                }
                Row->SetStringField(TEXT("asset"), Asset->GetPathName());
                Row->SetNumberField(TEXT("phaseSec"), Player.GetCurrentAssetTime());
                Row->SetNumberField(TEXT("blendInWeight"), Player.GetBlendInWeight());
                Row->SetNumberField(TEXT("poseLinkIndex"), Player.GetPoseLinkIndex());
                Row->SetBoolField(TEXT("active"), Player.IsActive());
                if (const int32 Count = Player.GetBlendInWeightsNum(); Count > 0)
                {
                    TArray<float> Weights;
                    Weights.SetNumUninitialized(Count);
                    Player.GetBlendInWeights(Weights);
                    Row->SetNumberField(TEXT("rootBlendAlpha"), Weights[0]);
                }
                Players.Add(MakeShared<FJsonValueObject>(Row));
            }
            auto Stack = MakeShared<FJsonObject>();
            Stack->SetStringField(TEXT("ref"), Property->GetName());
            Stack->SetArrayField(TEXT("players"), Players);
            StackNodes.Add(MakeShared<FJsonValueObject>(Stack));
        }
    }
    Probe->SetArrayField(TEXT("offsetNodes"), OffsetNodes);
    Probe->SetArrayField(TEXT("steeringNodes"), SteeringNodes);
    Probe->SetArrayField(TEXT("stacks"), StackNodes);
    Record->SetObjectField(TEXT("animationRoot"), Probe);
}
}
