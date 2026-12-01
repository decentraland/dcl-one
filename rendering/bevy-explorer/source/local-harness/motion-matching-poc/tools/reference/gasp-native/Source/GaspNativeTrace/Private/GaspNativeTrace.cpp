#include "Modules/ModuleManager.h"

#include "Animation/AnimClassInterface.h"
#include "Animation/AnimationAsset.h"
#include "Animation/AnimInstance.h"
#include "Animation/AnimMontage.h"
#include "BlendStack/AnimNode_BlendStack.h"
#include "Components/CapsuleComponent.h"
#include "Components/SkeletalMeshComponent.h"
#include "DefaultMovementSet/CharacterMoverComponent.h"
#include "DefaultMovementSet/InstantMovementEffects/BasicInstantMovementEffects.h"
#include "Dom/JsonObject.h"
#include "Engine/LocalPlayer.h"
#include "Engine/World.h"
#include "EnhancedInputSubsystems.h"
#include "EnhancedPlayerInput.h"
#include "GameFramework/CharacterMovementComponent.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PlayerController.h"
#include "HAL/FileManager.h"
#include "HAL/PlatformMisc.h"
#include "InputAction.h"
#include "InputKeyEventArgs.h"
#include "InputMappingContext.h"
#include "Misc/App.h"
#include "Misc/CommandLine.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "MotionWarpingComponent.h"
#include "MoverComponent.h"
#include "MoverDataModelTypes.h"
#include "MoverSimulationTypes.h"
#include "PoseSearch/AnimNode_MotionMatching.h"
#include "PoseSearch/PoseSearchDatabase.h"
#include "PoseSearch/PoseSearchFeatureChannel.h"
#include "PoseSearch/PoseSearchFeatureChannel_Heading.h"
#include "PoseSearch/PoseSearchFeatureChannel_Position.h"
#include "PoseSearch/PoseSearchFeatureChannel_Velocity.h"
#include "PoseSearch/PoseSearchIndex.h"
#include "PoseSearch/PoseSearchSchema.h"
#include "ProfilingDebugging/MiscTrace.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "UnrealClient.h"
#include "UObject/StructOnScope.h"
#include "UObject/UObjectIterator.h"
#include "UObject/UnrealType.h"

#if WITH_EDITOR
#include "PoseSearch/Trace/PoseSearchTraceLogger.h"
#include "Trace/Analysis.h"
#include "Trace/Analyzer.h"
#include "Trace/DataStream.h"
#endif

DEFINE_LOG_CATEGORY_STATIC(LogGaspNativeTrace, Log, All)

namespace
{
constexpr double StepSeconds = 1.0 / 60.0;
using FRow = TSharedPtr<FJsonObject>;
using FValues = TArray<TSharedPtr<FJsonValue>>;

FRow Row() { return MakeShared<FJsonObject>(); }

void AppendNumber(FValues& Values, double Number)
{
    Values.Add(MakeShared<FJsonValueNumber>(Number));
}

void AddVector(FRow Object, const TCHAR* Field, const FVector& Vector)
{
    FValues Values;
    AppendNumber(Values, Vector.X); AppendNumber(Values, Vector.Y); AppendNumber(Values, Vector.Z);
    Object->SetArrayField(Field, MoveTemp(Values));
}

FValues TransformValues(const FTransform& Transform)
{
    FValues Values;
    Values.Reserve(7);
    const FVector P = Transform.GetTranslation();
    const FQuat Q = Transform.GetRotation();
    AppendNumber(Values, P.X); AppendNumber(Values, P.Y); AppendNumber(Values, P.Z);
    AppendNumber(Values, Q.X); AppendNumber(Values, Q.Y); AppendNumber(Values, Q.Z); AppendNumber(Values, Q.W);
    return Values;
}

void AddObject(FValues& Objects, FRow Object)
{
    Objects.Add(MakeShared<FJsonValueObject>(MoveTemp(Object)));
}

bool RecordTraversalCheckInputs(APawn& Pawn, const FRow& Record)
{
    static const FName FunctionName(TEXT("GetTraversalCheckInputs"));
    UFunction* Function = Pawn.FindFunction(FunctionName);
    if (!Function || Function->NumParms != 1) return false;
    const auto* Result = CastField<FStructProperty>(Function->GetReturnProperty());
    if (!Result || !Result->Struct ||
        Result->Struct->GetPathName() != TEXT("/Game/Blueprints/Data/S_TraversalCheckInputs.S_TraversalCheckInputs"))
        return false;

    FStructOnScope Parameters(Function);
    uint8* Memory = Parameters.GetStructMemory();
    Pawn.ProcessEvent(Function, Memory);
    const void* Fields = Result->ContainerPtrToValuePtr<void>(Memory);
    FRow Inputs = Row();
    for (TFieldIterator<FProperty> It(Result->Struct); It; ++It)
    {
        const FProperty* Field = *It;
        const FString Name = Field->GetAuthoredName();
        const void* Value = Field->ContainerPtrToValuePtr<void>(Fields);
        if (const auto* Number = CastField<FNumericProperty>(Field))
        {
            Inputs->SetNumberField(Name, Number->IsFloatingPoint()
                ? Number->GetFloatingPointPropertyValue(Value) : static_cast<double>(Number->GetSignedIntPropertyValue(Value)));
        }
        else if (const auto* Struct = CastField<FStructProperty>(Field); Struct && Struct->Struct == TBaseStructure<FVector>::Get())
        {
            AddVector(Inputs, *Name, *static_cast<const FVector*>(Value));
        }
    }
    if (Inputs->Values.Num() != 6) return false;
    Record->SetObjectField(TEXT("traversalCheckInputs"), MoveTemp(Inputs));
    return true;
}

#if WITH_EDITOR
class FGaspQueryAnalyzer final : public UE::Trace::IAnalyzer
{
public:
    void OnAnalysisBegin(const FOnAnalysisContext& Context) override
    {
        Context.InterfaceBuilder.RouteEvent(1, "PoseSearch", "MotionMatchingState3");
    }

    bool OnEvent(uint16 RouteId, EStyle Style, const FOnEventContext& Context) override
    {
        using namespace UE::PoseSearch;
        FTraceMotionMatchingStateMessage Message;
        Message.Input(FPoseSearchCustomVersion::AddedInterruptModeToDebugger, Context.EventData.GetArrayView<uint8>("Data"));
        for (const auto& Source : Message.DatabaseEntries)
        {
            if (Source.QueryVector.IsEmpty()) continue;
            FRow Entry = Row();
            Entry->SetNumberField(TEXT("time"), Message.RecordingTime);
            Entry->SetStringField(TEXT("objectId"), LexToString(Source.DatabaseId));
            Entry->SetStringField(TEXT("animInstance"), LexToString(Message.AnimInstanceId));
            Entry->SetNumberField(TEXT("node"), Message.GetSearchId());
            Entry->SetNumberField(TEXT("interruptMode"), static_cast<int32>(Message.InterruptMode));
            FValues Query, Candidates;
            for (float Value : Source.QueryVector) AppendNumber(Query, Value);
            Entry->SetArrayField(TEXT("query"), MoveTemp(Query));
            for (const auto& Pose : Source.PoseEntries)
            {
                if (!Pose.Cost.IsValid()) continue;
                FValues Values;
                AppendNumber(Values, Pose.DbPoseIdx);
                AppendNumber(Values, static_cast<uint32>(Pose.PoseCandidateFlags));
                AppendNumber(Values, static_cast<float>(Pose.Cost));
                AppendNumber(Values, Pose.Cost.GetCostAddend());
                Candidates.Add(MakeShared<FJsonValueArray>(MoveTemp(Values)));
            }
            Entry->SetArrayField(TEXT("candidates"), MoveTemp(Candidates));
            FString Line;
            const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Line);
            FJsonSerializer::Serialize(Entry.ToSharedRef(), Writer);
            Json += Line;
            Json.AppendChar(TEXT('\n'));
        }
        return true;
    }

    FString Json;
};

bool ReadSearchTrace(const FString& Path, const FString& Output)
{
    UE::Trace::FFileDataStream Trace;
    if (!Trace.Open(*Path)) return false;
    FGaspQueryAnalyzer Analyzer;
    UE::Trace::FAnalysisContext Analysis;
    Analysis.AddAnalyzer(Analyzer);
    auto Processor = Analysis.Process(Trace);
    Processor.Wait();
    return !Analyzer.Json.IsEmpty() &&
        FFileHelper::SaveStringToFile(Analyzer.Json, *Output, FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}
#endif

USkeletalMeshComponent* FindMesh(APawn* Pawn, const FString& ComponentName)
{
    TInlineComponentArray<USkeletalMeshComponent*> Meshes(Pawn);
    USkeletalMeshComponent* Best = nullptr;
    for (USkeletalMeshComponent* Mesh : Meshes)
    {
        if (!Mesh->GetSkeletalMeshAsset()) continue;
        if (!ComponentName.IsEmpty())
        {
            if (Mesh->GetName() == ComponentName) return Mesh;
            continue;
        }
        if (Mesh->IsVisible() && !Mesh->bHiddenInGame && (!Best || Best->GetNumBones() < Mesh->GetNumBones()))
        {
            Best = Mesh;
        }
    }
    return Best;
}

template <typename TChannel>
void DescribeSample(FRow Object, const TChannel& Channel)
{
    Object->SetStringField(TEXT("bone"), Channel.Bone.BoneName.ToString());
    Object->SetStringField(TEXT("originBone"), Channel.OriginBone.BoneName.ToString());
    Object->SetStringField(TEXT("role"), Channel.SampleRole.ToString());
    Object->SetStringField(TEXT("originRole"), Channel.OriginRole.ToString());
    Object->SetNumberField(TEXT("sampleTime"), Channel.SampleTimeOffset);
    Object->SetNumberField(TEXT("originTime"), Channel.OriginTimeOffset);
    Object->SetNumberField(TEXT("samplingAttribute"), Channel.SamplingAttributeId);
    Object->SetStringField(TEXT("components"), StaticEnum<EComponentStrippingVector>()->GetNameStringByValue(
        static_cast<int64>(Channel.ComponentStripping)));
    Object->SetStringField(TEXT("pose"), StaticEnum<EInputQueryPose>()->GetNameStringByValue(
        static_cast<int64>(Channel.InputQueryPose)));
    Object->SetBoolField(TEXT("defaultBoneIsRoot"), Channel.bDefaultWithRootBone);
}

bool ExportSearchIndex(const UPoseSearchDatabase& Database, const FString& Directory)
{
    const auto* Schema = Database.Schema.Get();
    const auto& Index = Database.GetSearchIndex();
    if (!Schema || Index.GetNumPoses() == 0 || Index.WeightsSqrt.Num() != Schema->SchemaCardinality) return false;

    FRow Meta = Row();
    Meta->SetNumberField(TEXT("version"), 1);
    Meta->SetStringField(TEXT("database"), Database.GetPathName());
#if WITH_EDITOR && OBJECT_TRACE_ENABLED
    Meta->SetStringField(TEXT("objectId"), LexToString(FObjectTrace::GetObjectId(&Database)));
#endif
    Meta->SetStringField(TEXT("schema"), Schema->GetPathName());
    Meta->SetNumberField(TEXT("sampleHz"), Schema->SampleRate);
    Meta->SetNumberField(TEXT("cardinality"), Schema->SchemaCardinality);
    FValues Channels;
    Schema->IterateChannels([&Channels](const UPoseSearchFeatureChannel* Channel)
    {
        if (Channel->GetSubChannels().IsEmpty())
        {
            FRow Entry = Row();
            Entry->SetStringField(TEXT("type"), Channel->GetClass()->GetName());
            Entry->SetNumberField(TEXT("offset"), Channel->GetChannelDataOffset());
            Entry->SetNumberField(TEXT("size"), Channel->GetChannelCardinality());
            if (const auto* Position = Cast<UPoseSearchFeatureChannel_Position>(Channel))
            {
                DescribeSample(Entry, *Position);
                Entry->SetBoolField(TEXT("normalize"), Position->bNormalizeDisplacement);
            }
            else if (const auto* Velocity = Cast<UPoseSearchFeatureChannel_Velocity>(Channel))
            {
                DescribeSample(Entry, *Velocity);
                Entry->SetBoolField(TEXT("normalize"), Velocity->bNormalize);
                Entry->SetBoolField(TEXT("characterSpace"), Velocity->bUseCharacterSpaceVelocities);
            }
            else if (const auto* Heading = Cast<UPoseSearchFeatureChannel_Heading>(Channel))
            {
                DescribeSample(Entry, *Heading);
                Entry->SetNumberField(TEXT("axis"), static_cast<int32>(Heading->HeadingAxis));
            }
            AddObject(Channels, MoveTemp(Entry));
        }
        return true;
    });
    Meta->SetArrayField(TEXT("channels"), MoveTemp(Channels));
    FValues Assets;
    for (const auto& Entry : Index.Assets)
    {
        const UObject* Asset = Database.GetAnimationAsset(Entry.GetSourceAssetIdx());
        if (!Asset) return false;
        FRow Exported = Row();
        Exported->SetStringField(TEXT("path"), Asset->GetPathName());
        Exported->SetBoolField(TEXT("mirrored"), Entry.IsMirrored());
        Exported->SetNumberField(TEXT("first"), Entry.GetFirstPoseIdx());
        Exported->SetNumberField(TEXT("count"), Entry.GetNumPoses());
        Exported->SetNumberField(TEXT("startTime"), Entry.GetTimeFromPoseIndex(Entry.GetFirstPoseIdx(), Schema->SampleRate));
        AddObject(Assets, MoveTemp(Exported));
    }
    Meta->SetArrayField(TEXT("assets"), MoveTemp(Assets));

    const FString Path = FPaths::Combine(Directory, Database.GetName());
    if (!Index.PCAValues.IsEmpty())
    {
        const int32 Components = Index.PCAProjectionMatrix.Num() / Schema->SchemaCardinality;
        if (Components <= 0 || Index.PCAValues.Num() % Components != 0) return false;
        FRow Pca = Row();
        Pca->SetNumberField(TEXT("dimensions"), Components);
        Pca->SetNumberField(TEXT("points"), Index.PCAValues.Num() / Components);
        Pca->SetNumberField(TEXT("neighbors"), Database.KDTreeQueryNumNeighbors);
        Pca->SetNumberField(TEXT("expandedLimit"), Database.KDTreeQueryNumNeighborsWithDuplicates);
        Meta->SetObjectField(TEXT("pca"), MoveTemp(Pca));

        TArray<float> Encoded;
        Encoded.Append(Index.Mean.GetData(), Index.Mean.Num());
        Encoded.Append(Index.PCAProjectionMatrix.GetData(), Index.PCAProjectionMatrix.Num());
        Encoded.Append(Index.PCAValues.GetData(), Index.PCAValues.Num());
        TArray<uint32> PoseToPoint;
        Index.GetPoseToPCAValuesVectorIndexes(PoseToPoint);
        for (int32 Pose = 0; Pose < Index.GetNumPoses(); ++Pose)
        {
            const int32 Point = PoseToPoint.IsEmpty() ? Pose :
                PoseToPoint.IsValidIndex(Pose) ? static_cast<int32>(PoseToPoint[Pose]) : INDEX_NONE;
            Encoded.Add(static_cast<float>(Point));
        }
        const TArrayView64<const uint8> Bytes(reinterpret_cast<const uint8*>(Encoded.GetData()),
            static_cast<int64>(Encoded.Num()) * sizeof(float));
        if (!FFileHelper::SaveArrayToFile(Bytes, *(Path + TEXT(".pca.f32")))) return false;
    }

    // Float32 LE: one weight vector, then the dense features and cost metadata of each index row.
    TArray<float> Data;
    Data.Reserve(Schema->SchemaCardinality + Index.GetNumPoses() * (Schema->SchemaCardinality + 3));
    Data.Append(Index.WeightsSqrt.GetData(), Index.WeightsSqrt.Num());
    TArray<float> Reconstructed;
    for (int32 Pose = 0; Pose < Index.GetNumPoses(); ++Pose)
    {
        const TConstArrayView<float> Values = Index.GetPoseValuesSafe(Pose, Reconstructed);
        if (Values.Num() != Schema->SchemaCardinality) return false;
        Data.Append(Values.GetData(), Values.Num());
        const auto& RowMeta = Index.PoseMetadata[Pose];
        Data.Add(RowMeta.GetCostAddend());
        Data.Add(static_cast<float>(RowMeta.GetAssetIndex()));
        Data.Add(RowMeta.IsBlockTransition() ? 1.f : 0.f);
    }
    Meta->SetNumberField(TEXT("poses"), Index.GetNumPoses());
    const TArrayView64<const uint8> Bytes(reinterpret_cast<const uint8*>(Data.GetData()),
        static_cast<int64>(Data.Num()) * sizeof(float));
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    return FJsonSerializer::Serialize(Meta.ToSharedRef(), Writer) &&
        FFileHelper::SaveArrayToFile(Bytes, *(Path + TEXT(".f32"))) &&
        FFileHelper::SaveStringToFile(Json, *(Path + TEXT(".json")), FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

FValues RecordAnim(UAnimInstance* Anim, const FString& SearchDirectory, TSet<FString>& ExportedIndexes)
{
    FValues Nodes;
    if (!Anim) return Nodes;
    const IAnimClassInterface* Interface = IAnimClassInterface::GetFromClass(Anim->GetClass());
    if (!Interface) return Nodes;
    for (const FStructProperty* Property : Interface->GetAnimNodeProperties())
    {
        if (!Property->Struct->IsChildOf(FAnimNode_BlendStack_Standalone::StaticStruct())) continue;
        const auto& Stack = *Property->ContainerPtrToValuePtr<FAnimNode_BlendStack_Standalone>(Anim);
        if (Stack.AnimPlayers.IsEmpty()) continue;
        FRow State = Row();
        State->SetStringField(TEXT("node"), Property->GetName());
        State->SetStringField(TEXT("kind"), Property->Struct->GetName());
        if (const UAnimationAsset* Asset = Stack.GetAnimAsset())
        {
            State->SetStringField(TEXT("asset"), Asset->GetPathName());
            State->SetNumberField(TEXT("phaseSec"), Stack.GetCurrentAssetTime());
            State->SetNumberField(TEXT("durationSec"), Stack.GetCurrentAssetLength());
        }
        FValues Players;
        for (const FBlendStackAnimPlayer& Player : Stack.AnimPlayers)
        {
            const UAnimationAsset* Asset = Player.GetAnimationAsset();
            if (!Asset) continue;
            FRow Entry = Row();
            Entry->SetStringField(TEXT("asset"), Asset->GetPathName());
            Entry->SetNumberField(TEXT("phaseSec"), Player.GetCurrentAssetTime());
            Entry->SetNumberField(TEXT("durationSec"), Player.GetCurrentAssetLength());
            Entry->SetNumberField(TEXT("blendInWeight"), Player.GetBlendInWeight());
            Entry->SetNumberField(TEXT("rate"), Player.GetPlayRate());
            Entry->SetBoolField(TEXT("active"), Player.IsActive());
            Entry->SetBoolField(TEXT("mirror"), Player.GetMirror());
            Entry->SetBoolField(TEXT("loop"), Player.IsLooping());
            AddVector(Entry, TEXT("blendParameters"), Player.GetBlendParameters());
            AddObject(Players, MoveTemp(Entry));
        }
        State->SetArrayField(TEXT("players"), MoveTemp(Players));
        // The legacy CMC graph can expose search metadata directly. The 5.8 Mover
        // Chooser can instead search from its Pose Match column and feed a regular Stack.
        if (Property->Struct->IsChildOf(FAnimNode_MotionMatching::StaticStruct()))
        {
            const auto& Node = *Property->ContainerPtrToValuePtr<FAnimNode_MotionMatching>(Anim);
            const auto& Result = Node.GetMotionMatchingState().SearchResult;
            if (Result.SelectedDatabase)
            {
                State->SetStringField(TEXT("database"), Result.SelectedDatabase->GetPathName());
                if (!SearchDirectory.IsEmpty() && !ExportedIndexes.Contains(Result.SelectedDatabase->GetPathName()) &&
                    ExportSearchIndex(*Result.SelectedDatabase, SearchDirectory))
                {
                    ExportedIndexes.Add(Result.SelectedDatabase->GetPathName());
                }
            }
            if (Result.SelectedAnim)
                State->SetStringField(TEXT("selectedAsset"), Result.SelectedAnim->GetPathName());
            State->SetNumberField(TEXT("selectedTimeSec"), Result.SelectedTime);
            if (Result.SearchCost < MAX_flt) State->SetNumberField(TEXT("searchCost"), Result.SearchCost);
            State->SetBoolField(TEXT("continuingPose"), Result.bIsContinuingPoseSearch);
        }
        AddObject(Nodes, MoveTemp(State));
    }
    return Nodes;
}
}

class FGaspNativeTrace final : public IModuleInterface
{
public:
    void StartupModule() override
    {
        const TCHAR* Command = FCommandLine::Get();
#if WITH_EDITOR
        FString SearchTrace, SearchQueries;
        if (FParse::Value(Command, TEXT("GaspReadSearchTrace="), SearchTrace))
        {
            const bool bOk = FParse::Value(Command, TEXT("GaspSearchQueries="), SearchQueries) &&
                ReadSearchTrace(SearchTrace, SearchQueries);
            FPlatformMisc::RequestExitWithStatus(true, bOk ? 0 : 1);
            return;
        }
#endif
        if (!FParse::Value(Command, TEXT("GaspTape="), TapePath)) return;
        FParse::Value(Command, TEXT("GaspTrace="), Destination);
        FParse::Value(Command, TEXT("GaspMeshComponent="), MeshName);
        FParse::Value(Command, TEXT("GaspPawnContains="), PawnFilter);
        FParse::Value(Command, TEXT("GaspShotsDir="), ShotsDir);
        FParse::Value(Command, TEXT("GaspSearchDir="), SearchDirectory);
        if (!SearchDirectory.IsEmpty())
        {
            SearchDirectory = FPaths::ConvertRelativePathToFull(SearchDirectory);
            IFileManager::Get().MakeDirectory(*SearchDirectory, true);
        }
        FParse::Value(Command, TEXT("GaspBootFrames="), BootFrames);
        bAllowCmc = FParse::Param(Command, TEXT("GaspAllowCmc"));
        bCycleStockPawn = FParse::Param(Command, TEXT("GaspCycleStockPawn"));
        bSelfTest = FParse::Param(Command, TEXT("GaspSelfTest"));
        bExportTraversalIndexes = FParse::Param(Command, TEXT("GaspTraversalIndexes"));
        bRecordTraversalCheckInputs = FParse::Param(Command, TEXT("GaspTraversalCheckInputs"));
        bHeadless = FParse::Param(Command, TEXT("nullrhi"));
        if (Destination.IsEmpty() || !LoadTape())
        {
            Fail(TEXT("A valid -GaspTape JSON and -GaspTrace NDJSON path are required"));
            return;
        }
        Destination = FPaths::ConvertRelativePathToFull(Destination);
        IFileManager::Get().MakeDirectory(*FPaths::GetPath(Destination), true);
        Output.Reset(IFileManager::Get().CreateFileWriter(*Destination));
        if (!Output)
        {
            Fail(TEXT("Cannot open the requested NDJSON trace"));
            return;
        }
        FApp::SetUseFixedTimeStep(true);
        FApp::SetFixedDeltaTime(BootFrames > 0 ? StepSeconds : FrameSeconds[0]);
        Pre = FWorldDelegates::OnWorldPreActorTick.AddRaw(this, &FGaspNativeTrace::BeforeActors);
        Post = FWorldDelegates::OnWorldPostActorTick.AddRaw(this, &FGaspNativeTrace::AfterActors);
    }

    void ShutdownModule() override
    {
        FWorldDelegates::OnWorldPreActorTick.Remove(Pre);
        FWorldDelegates::OnWorldPostActorTick.Remove(Post);
        Output.Reset();
    }

private:
    bool LoadTape()
    {
        FString Text;
        if (!FFileHelper::LoadFileToString(Text, *TapePath) ||
            !FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Tape) || !Tape) return false;
        const FValues* Values = nullptr;
        if (!Tape->TryGetArrayField(TEXT("frames"), Values)) return false;
        if (Tape->HasField(TEXT("spawn")))
        {
            const FRow* Spawn = nullptr;
            const FValues* Center = nullptr;
            if (!Tape->TryGetObjectField(TEXT("spawn"), Spawn) ||
                !(*Spawn)->TryGetArrayField(TEXT("capsuleCenterCm"), Center) || Center->Num() != 3 ||
                !(*Spawn)->TryGetNumberField(TEXT("yawDegrees"), SpawnYawDegrees) ||
                !FMath::IsFinite(SpawnYawDegrees)) return false;
            for (const auto& Coordinate : *Center)
            {
                if (!Coordinate.IsValid() || Coordinate->Type != EJson::Number ||
                    !FMath::IsFinite(Coordinate->AsNumber())) return false;
            }
            SpawnCenter = FVector((*Center)[0]->AsNumber(), (*Center)[1]->AsNumber(), (*Center)[2]->AsNumber());
        }
        for (const auto& Value : *Values)
        {
            const FRow Frame = Value->AsObject();
            if (!Frame) return false;
            double Seconds = StepSeconds;
            if (Frame->HasField(TEXT("deltaSeconds")))
            {
                if (!Frame->TryGetNumberField(TEXT("deltaSeconds"), Seconds) ||
                    !FMath::IsFinite(Seconds) || Seconds <= 0.0 || Seconds > 0.25) return false;
                bSampledTime = true;
            }
            Frames.Add(Frame);
            FrameSeconds.Add(Seconds);
        }
        const FValues* Ticks = nullptr;
        if (Tape->TryGetArrayField(TEXT("captureTicks"), Ticks))
        {
            for (const auto& TickValue : *Ticks) CaptureTicks.Add(static_cast<int32>(TickValue->AsNumber()));
        }
        const FRow* Mapping = nullptr;
        if (Tape->TryGetObjectField(TEXT("keys"), Mapping))
        {
            FString Name;
            if ((*Mapping)->TryGetStringField(TEXT("walk"), Name)) WalkKey = FKey(FName(*Name));
            if ((*Mapping)->TryGetStringField(TEXT("sprint"), Name)) SprintKey = FKey(FName(*Name));
            if ((*Mapping)->TryGetStringField(TEXT("jump"), Name)) JumpKey = FKey(FName(*Name));
            (*Mapping)->TryGetBoolField(TEXT("walkToggle"), bWalkToggle);
        }
        return !Frames.IsEmpty() && WalkKey.IsValid() && SprintKey.IsValid() && JumpKey.IsValid();
    }

    void Write(FRow Object)
    {
        FString Line;
        auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Line);
        FJsonSerializer::Serialize(Object.ToSharedRef(), Writer);
        Line.AppendChar(TEXT('\n'));
        FTCHARToUTF8 Encoded(*Line);
        Output->Serialize(const_cast<ANSICHAR*>(Encoded.Get()), Encoded.Length());
    }

    void Fail(const TCHAR* Message)
    {
        UE_LOG(LogGaspNativeTrace, Error, TEXT("%s"), Message);
        bDone = true;
        FPlatformMisc::RequestExitWithStatus(false, 1, TEXT("GaspNativeTrace"));
    }

    UEnhancedPlayerInput* GetEnhanced(APlayerController* PC) const
    {
        const auto* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(PC->GetLocalPlayer());
        return Subsystem ? Subsystem->GetPlayerInput() : nullptr;
    }

    void StartSelfTest(APlayerController* PC)
    {
        auto* Subsystem = ULocalPlayer::GetSubsystem<UEnhancedInputLocalPlayerSubsystem>(PC->GetLocalPlayer());
        if (!Subsystem) return;
        UInputMappingContext* Context = NewObject<UInputMappingContext>(Subsystem, TEXT("GaspTraceTestContext"));
        UInputAction* Action = NewObject<UInputAction>(Context, TEXT("GaspTraceTestForward"));
        Action->ValueType = EInputActionValueType::Boolean;
        Context->MapKey(Action, EKeys::W);
        Subsystem->AddMappingContext(Context, 100);
    }

    void Key(APlayerController* PC, const FKey& Key, bool Down)
    {
        const bool WasDown = Held.Contains(Key);
        if (Down == WasDown) return;
        PC->InputKey(FInputKeyEventArgs::CreateSimulated(Key, Down ? IE_Pressed : IE_Released, Down ? 1.f : 0.f));
        if (Down) Held.Add(Key); else Held.Remove(Key);
    }

    void CycleStockPawn(APlayerController* PC)
    {
        if (!CycleKey.IsValid())
        {
            for (const FEnhancedActionKeyMapping& Mapping : GetEnhanced(PC)->GetEnhancedActionMappingsView())
            {
                if (Mapping.Action && Mapping.Action->GetFName() == TEXT("IA_NextPawn") && !Mapping.Key.IsGamepadKey())
                {
                    CycleKey = Mapping.Key;
                    break;
                }
            }
            if (!CycleKey.IsValid())
            {
                if (++Waited > 600) Fail(TEXT("Could not find the sample's active IA_NextPawn mapping"));
                return;
            }
        }
        if (Held.Contains(CycleKey))
        {
            Key(PC, CycleKey, false);
            return;
        }
        if (CycleDelay > 0)
        {
            --CycleDelay;
            return;
        }
        if (CycleAttempts >= 6)
        {
            Fail(TEXT("The sample's Next Pawn action did not reach the requested pawn"));
            return;
        }
        ++CycleAttempts;
        CycleDelay = 30;
        Key(PC, CycleKey, true);
    }

    void BeforeActors(UWorld* World, ELevelTick, float DeltaSeconds)
    {
        if (bDone || !World->IsGameWorld() || World->GetNetMode() == NM_DedicatedServer) return;
        APlayerController* PC = World->GetFirstPlayerController();
        if (!PC || !PC->IsLocalController() || !PC->GetPawn() || !GetEnhanced(PC))
        {
            if (++Waited > 600) Fail(TEXT("No local player pawn with Enhanced Input"));
            return;
        }
        APawn* Pawn = PC->GetPawn();
        if (!PawnFilter.IsEmpty() && !Pawn->GetClass()->GetPathName().Contains(PawnFilter))
        {
            if (bCycleStockPawn) CycleStockPawn(PC);
            else Fail(TEXT("The stock level spawned a different pawn than -GaspPawnContains"));
            return;
        }
        if (CycleKey.IsValid())
        {
            Key(PC, CycleKey, false);
            CycleKey = FKey();
            Waited = 0;
        }
        if (!bAllowCmc && !bSelfTest && !Pawn->FindComponentByClass<UMoverComponent>())
        {
            Fail(TEXT("Expected a Mover pawn. Choose the sample's Mover game mode in the map URL or pass -GaspAllowCmc for legacy capture."));
            return;
        }
        if (bSelfTest && !bSelfTestConfigured)
        {
            bSelfTestConfigured = true;
            StartSelfTest(PC);
        }
        if (bHeadless)
        {
            if (auto* Mesh = FindMesh(Pawn, MeshName))
                Mesh->VisibilityBasedAnimTickOption = EVisibilityBasedAnimTickOption::AlwaysTickPoseAndRefreshBones;
        }
        if (SpawnCenter.IsSet() && !PositionStockMover(PC, Pawn)) return;
        if (Waited++ < BootFrames)
        {
            if (Waited == BootFrames) FApp::SetFixedDeltaTime(FrameSeconds[0]);
            return;
        }
        if (Tick >= Frames.Num()) return;
        if (!FMath::IsNearlyEqual(static_cast<double>(DeltaSeconds), FrameSeconds[Tick], 1e-6))
        {
            Fail(TEXT("Game delta differs from the tape. Check game time dilation and fixed-step launch options."));
            return;
        }
        if (Tick == 0) RecordHeader(World, PC, Pawn);
        if (bDone) return;
        const FRow Frame = Frames[Tick];
        Key(PC, EKeys::W, Frame->GetNumberField(TEXT("forward")) > 0.5);
        Key(PC, EKeys::S, Frame->GetNumberField(TEXT("forward")) < -0.5);
        Key(PC, EKeys::D, Frame->GetNumberField(TEXT("right")) > 0.5);
        Key(PC, EKeys::A, Frame->GetNumberField(TEXT("right")) < -0.5);
        const bool Walk = Frame->GetBoolField(TEXT("walk"));
        Key(PC, WalkKey, bWalkToggle ? Walk != bPreviousWalk : Walk);
        bPreviousWalk = Walk;
        Key(PC, SprintKey, Frame->GetBoolField(TEXT("sprint")));
        Key(PC, JumpKey, Frame->GetBoolField(TEXT("jump")));
        if (JumpKey != EKeys::MiddleMouseButton)
        {
            bool bStrafe = false;
            Frame->TryGetBoolField(TEXT("strafe"), bStrafe);
            Key(PC, EKeys::MiddleMouseButton, bStrafe != bPreviousStrafe);
            bPreviousStrafe = bStrafe;
        }
        if (JumpKey != EKeys::RightMouseButton)
        {
            bool bAim = false;
            Frame->TryGetBoolField(TEXT("aim"), bAim);
            Key(PC, EKeys::RightMouseButton, bAim);
        }
        double Yaw = 0.0;
        if (Frame->TryGetNumberField(TEXT("cameraYawDegrees"), Yaw))
        {
            FRotator View = PC->GetControlRotation();
            View.Yaw = Yaw;
            PC->SetControlRotation(View);
        }
        TRACE_BOOKMARK(TEXT("GASP tape tick %d"), Tick);
        ActiveWorld = World;
    }

    bool PositionStockMover(APlayerController* PC, APawn* Pawn)
    {
        if (bSpawnReached) return true;
        if (SpawnWait == 0)
        {
            auto* Mover = Pawn->FindComponentByClass<UMoverComponent>();
            if (!Mover)
            {
                Fail(TEXT("A positioned tape requires the stock Mover pawn"));
                return false;
            }
            auto Teleport = MakeShared<FTeleportEffect>();
            Teleport->TargetLocation = SpawnCenter.GetValue();
            Teleport->TargetRotation = FRotator(0, SpawnYawDegrees, 0);
            Teleport->bUseActorRotation = false;
            Mover->QueueInstantMovementEffect(Teleport);
            PC->SetControlRotation(Teleport->TargetRotation);
        }
        else
        {
            const FVector Offset = Pawn->GetActorLocation() - SpawnCenter.GetValue();
            if (Offset.SizeSquared2D() <= 1.0 && FMath::Abs(Offset.Z) <= 5.0 &&
                FMath::Abs(FMath::FindDeltaAngleDegrees(Pawn->GetActorRotation().Yaw, SpawnYawDegrees)) <= 1.0)
            {
                bSpawnReached = true;
                Waited = 0;
                FApp::SetFixedDeltaTime(BootFrames > 0 ? StepSeconds : FrameSeconds[0]);
                return false;
            }
        }
        if (++SpawnWait > 120)
        {
            Fail(*FString::Printf(TEXT("Stock Mover spawn expected %s at yaw %.1f; observed %s at yaw %.1f"),
                *SpawnCenter->ToString(), SpawnYawDegrees, *Pawn->GetActorLocation().ToString(), Pawn->GetActorRotation().Yaw));
        }
        return false;
    }

    void RecordHeader(UWorld* World, APlayerController* PC, APawn* Pawn)
    {
        const auto* Enhanced = GetEnhanced(PC);
        FValues Mappings;
        TSet<FKey> MappedKeys;
        for (const FEnhancedActionKeyMapping& Binding : Enhanced->GetEnhancedActionMappingsView())
        {
            if (!Binding.Action) continue;
            MappedKeys.Add(Binding.Key);
            FRow Mapping = Row();
            Mapping->SetStringField(TEXT("key"), Binding.Key.GetFName().ToString());
            Mapping->SetStringField(TEXT("action"), Binding.Action->GetPathName());
            AddObject(Mappings, MoveTemp(Mapping));
        }
        FRow Header = Row();
        Header->SetStringField(TEXT("type"), TEXT("header"));
        Header->SetStringField(TEXT("units"), TEXT("UE centimeters; X forward, Y right, Z up; quaternion XYZW"));
        Header->SetStringField(TEXT("world"), World->GetMapName());
        Header->SetStringField(TEXT("pawn"), Pawn->GetClass()->GetPathName());
        Header->SetStringField(TEXT("movement"), Pawn->FindComponentByClass<UMoverComponent>() ? TEXT("Mover") :
            Pawn->FindComponentByClass<UCharacterMovementComponent>() ? TEXT("CMC") : TEXT("other"));
        Header->SetArrayField(TEXT("mappings"), MoveTemp(Mappings));
        Header->SetNumberField(TEXT("stockPawnChanges"), CycleAttempts);
        Header->SetBoolField(TEXT("nullRhi"), bHeadless);
        Header->SetBoolField(TEXT("selfTest"), bSelfTest);
        Header->SetBoolField(TEXT("sampledTime"), bSampledTime);
        if (bRecordTraversalCheckInputs) Header->SetBoolField(TEXT("traversalCheckInputs"), true);
        Header->SetNumberField(TEXT("fps"), 60);
        if (SpawnCenter.IsSet()) Header->SetArrayField(TEXT("startActor"), TransformValues(Pawn->GetActorTransform()));
        Header->SetObjectField(TEXT("tape"), Tape);
        Write(MoveTemp(Header));
        if (bSelfTest) return;
        for (const FRow& Frame : Frames)
        {
            const double Forward = Frame->GetNumberField(TEXT("forward"));
            const double Right = Frame->GetNumberField(TEXT("right"));
            if ((Forward > 0.5 && !MappedKeys.Contains(EKeys::W)) ||
                (Forward < -0.5 && !MappedKeys.Contains(EKeys::S)) ||
                (Right > 0.5 && !MappedKeys.Contains(EKeys::D)) ||
                (Right < -0.5 && !MappedKeys.Contains(EKeys::A)) ||
                (Frame->GetBoolField(TEXT("walk")) && !MappedKeys.Contains(WalkKey)) ||
                (Frame->GetBoolField(TEXT("sprint")) && !MappedKeys.Contains(SprintKey)) ||
                (Frame->GetBoolField(TEXT("jump")) && !MappedKeys.Contains(JumpKey)))
            {
                Fail(TEXT("A tape key lacks an active stock Enhanced Input mapping. Inspect the NDJSON header and set the corresponding gait key."));
                return;
            }
        }
    }

    void AfterActors(UWorld* World, ELevelTick, float DeltaSeconds)
    {
        if (bDone || ActiveWorld.Get() != World) return;
        ActiveWorld.Reset();
        APlayerController* PC = World->GetFirstPlayerController();
        APawn* Pawn = PC ? PC->GetPawn() : nullptr;
        if (!Pawn || !GetEnhanced(PC))
        {
            Fail(TEXT("Local pawn disappeared during the replay"));
            return;
        }
        auto* Mover = Pawn->FindComponentByClass<UMoverComponent>();
        auto* Capsule = Pawn->FindComponentByClass<UCapsuleComponent>();
        auto* CMC = Pawn->FindComponentByClass<UCharacterMovementComponent>();
        auto* Mesh = FindMesh(Pawn, MeshName);
        if (!Mesh && !bSelfTest)
        {
            Fail(TEXT("No visible skeletal mesh on the local pawn. Pass -GaspMeshComponent if the sample uses a different component."));
            return;
        }
        FRow Record = Row();
        Record->SetStringField(TEXT("type"), TEXT("frame"));
        Record->SetNumberField(TEXT("tick"), Tick);
        Record->SetNumberField(TEXT("dt"), DeltaSeconds);
        Record->SetNumberField(TEXT("time"), bSampledTime ? SampledTime : Tick * StepSeconds);
        Record->SetObjectField(TEXT("input"), Frames[Tick]);
        Record->SetNumberField(TEXT("cameraYawDegrees"), PC->GetControlRotation().Yaw);
        Record->SetArrayField(TEXT("actor"), TransformValues(Pawn->GetActorTransform()));
        AddVector(Record, TEXT("velocity"), Mover ? Mover->GetVelocity() : Pawn->GetVelocity());
        if (Capsule)
        {
            Record->SetArrayField(TEXT("capsule"), TransformValues(Capsule->GetComponentTransform()));
            Record->SetNumberField(TEXT("capsuleRadius"), Capsule->GetScaledCapsuleRadius());
            Record->SetNumberField(TEXT("capsuleHalfHeight"), Capsule->GetScaledCapsuleHalfHeight());
        }
        if (Mover)
        {
            Record->SetStringField(TEXT("movementMode"), Mover->GetMovementModeName().ToString());
            if (const auto* Input = Mover->GetLastInputCmd().InputCollection.FindDataByType<FCharacterDefaultInputs>())
            {
                AddVector(Record, TEXT("moverInput"), Input->GetMoveInput_WorldSpace());
                AddVector(Record, TEXT("moverFacing"), Input->GetOrientationIntentDir_WorldSpace());
            }
            if (const auto* CharacterMover = Cast<UCharacterMoverComponent>(Mover))
                Record->SetBoolField(TEXT("grounded"), CharacterMover->IsOnGround());
            if (SpawnCenter.IsSet())
            {
                FHitResult Floor;
                if (Mover->TryGetFloorCheckHitResult(Floor) && Floor.IsValidBlockingHit())
                {
                    FRow Contact = Row();
                    AddVector(Contact, TEXT("point"), Floor.ImpactPoint);
                    AddVector(Contact, TEXT("normal"), Floor.ImpactNormal);
                    if (const UPrimitiveComponent* Surface = Floor.GetComponent())
                        Contact->SetStringField(TEXT("surface"), Surface->GetPathName());
                    Record->SetObjectField(TEXT("floorContact"), MoveTemp(Contact));
                }
            }
        }
        else if (CMC)
        {
            Record->SetStringField(TEXT("movementMode"), CMC->GetMovementName());
            Record->SetBoolField(TEXT("grounded"), CMC->IsMovingOnGround());
        }
        if (bRecordTraversalCheckInputs && (!Mover || !RecordTraversalCheckInputs(*Pawn, Record)))
        {
            Fail(TEXT("Expected the stock Mover GetTraversalCheckInputs function and its six trace fields"));
            return;
        }
        RecordInput(PC, Record);
        if (Mesh)
        {
            RecordMesh(Mesh, Record);
            RecordAllStacks(Pawn, Record);
            if (SpawnCenter.IsSet()) RecordMontage(Mesh->GetAnimInstance(), Record);
        }
        if (Record->HasField(TEXT("activeMontage")))
        {
            RecordWarpTargets(Pawn, Record);
            if (bExportTraversalIndexes) ExportTraversalIndexes();
        }
        Write(MoveTemp(Record));
        if (!bHeadless && !ShotsDir.IsEmpty() && CaptureTicks.Contains(Tick))
        {
            const FString Path = FPaths::Combine(ShotsDir, FString::Printf(TEXT("tick%06d.png"), Tick));
            FScreenshotRequest::RequestScreenshot(Path, false, false);
        }
        SampledTime += FrameSeconds[Tick];
        if (++Tick == Frames.Num())
        {
            for (FKey HeldKey : Held) PC->InputKey(FInputKeyEventArgs::CreateSimulated(HeldKey, IE_Released, 0.f));
            FRow Complete = Row();
            Complete->SetStringField(TEXT("type"), TEXT("complete"));
            Complete->SetNumberField(TEXT("frames"), Tick);
            Write(MoveTemp(Complete));
            Output.Reset();
            bDone = true;
            UE_LOG(LogGaspNativeTrace, Display, TEXT("Wrote %d input/pose frames to %s"), Tick, *Destination);
            FPlatformMisc::RequestExit(false, TEXT("GaspNativeTrace"));
        }
        else if (bSampledTime)
        {
            FApp::SetFixedDeltaTime(FrameSeconds[Tick]);
        }
    }

    void RecordInput(APlayerController* PC, FRow Record)
    {
        const auto* Enhanced = GetEnhanced(PC);
        TSet<const UInputAction*> Seen;
        FValues Values;
        for (const auto& Mapping : Enhanced->GetEnhancedActionMappingsView())
        {
            const UInputAction* Action = Mapping.Action;
            if (!Action || Seen.Contains(Action)) continue;
            Seen.Add(Action);
            const auto* Instance = Enhanced->FindActionInstanceData(Action);
            if (!Instance || Instance->GetTriggerEvent() == ETriggerEvent::None) continue;
            FRow Value = Row();
            Value->SetStringField(TEXT("action"), Action->GetPathName());
            Value->SetNumberField(TEXT("trigger"), static_cast<uint8>(Instance->GetTriggerEvent()));
            AddVector(Value, TEXT("value"), Enhanced->GetActionValue(Action).Get<FVector>());
            AddObject(Values, MoveTemp(Value));
        }
        Record->SetArrayField(TEXT("actions"), MoveTemp(Values));
    }

    void RecordMesh(USkeletalMeshComponent* Mesh, FRow Record)
    {
        Record->SetStringField(TEXT("mesh"), Mesh->GetName());
        Record->SetStringField(TEXT("meshAsset"), Mesh->GetSkeletalMeshAsset()->GetPathName());
        Record->SetArrayField(TEXT("meshWorld"), TransformValues(Mesh->GetComponentTransform()));
        Record->SetNumberField(TEXT("boneRevision"), Mesh->GetBoneTransformRevisionNumber());
        FRow Joints = Row();
        for (int32 Bone = 0; Bone < Mesh->GetNumBones(); ++Bone)
        {
            Joints->SetArrayField(Mesh->GetBoneName(Bone).ToString(), TransformValues(Mesh->GetBoneTransform(Bone)));
        }
        Record->SetObjectField(TEXT("joints"), MoveTemp(Joints));
    }

    void ExportTraversalIndexes()
    {
        if (SearchDirectory.IsEmpty()) return;
        bool bFound = false;
        for (TObjectIterator<UPoseSearchDatabase> It; It; ++It)
        {
            const FString Path = It->GetPathName();
            if (!Path.Contains(TEXT("CHT_TraversalMontages_Mover")) || ExportedIndexes.Contains(Path)) continue;
            if (ExportSearchIndex(**It, SearchDirectory))
            {
                ExportedIndexes.Add(Path);
                bFound = true;
            }
        }
        if (bFound) bExportTraversalIndexes = false;
    }

    void RecordWarpTargets(const APawn* Pawn, const FRow& Record)
    {
        const auto* Warping = Pawn->FindComponentByClass<UMotionWarpingComponent>();
        if (!Warping || Warping->GetWarpTargets().IsEmpty()) return;
        const FRow Targets = MakeShared<FJsonObject>();
        for (const FMotionWarpingTarget& Target : Warping->GetWarpTargets())
            Targets->SetArrayField(Target.Name.ToString(), TransformValues(Target.GetTargetTrasform()));
        Record->SetObjectField(TEXT("warpTargets"), Targets);
    }

    void RecordMontage(UAnimInstance* Anim, const FRow& Record)
    {
        const UAnimMontage* Montage = Anim ? Anim->GetCurrentActiveMontage() : nullptr;
        const FAnimMontageInstance* Instance = Montage ? Anim->GetActiveInstanceForMontage(Montage) : nullptr;
        if (!Instance) return;
        FRow State = Row();
        State->SetStringField(TEXT("asset"), Montage->GetPathName());
        State->SetNumberField(TEXT("phaseSec"), Instance->GetPosition());
        State->SetNumberField(TEXT("weight"), Instance->GetWeight());
        State->SetNumberField(TEXT("playRate"), Instance->GetPlayRate());
        Record->SetObjectField(TEXT("activeMontage"), MoveTemp(State));
    }

    void RecordAllStacks(APawn* Pawn, FRow Record)
    {
        FValues Sources;
        TInlineComponentArray<USkeletalMeshComponent*> Meshes(Pawn);
        for (const USkeletalMeshComponent* Mesh : Meshes)
        {
            auto Add = [&](UAnimInstance* Instance, const TCHAR* Role)
            {
                if (!Instance) return;
                FValues Stacks = RecordAnim(Instance, SearchDirectory, ExportedIndexes);
                if (Stacks.IsEmpty()) return;
                FRow Source = Row();
                Source->SetStringField(TEXT("mesh"), Mesh->GetName());
                Source->SetStringField(TEXT("role"), Role);
                Source->SetStringField(TEXT("animBlueprint"), Instance->GetClass()->GetPathName());
                Source->SetArrayField(TEXT("nodes"), MoveTemp(Stacks));
                AddObject(Sources, MoveTemp(Source));
            };
            Add(Mesh->GetAnimInstance(), TEXT("main"));
            Add(Mesh->GetPostProcessInstance(), TEXT("postProcess"));
            for (UAnimInstance* Linked : Mesh->GetLinkedAnimInstances())
                Add(Linked, TEXT("linked"));
        }
        Record->SetArrayField(TEXT("blendStackSources"), MoveTemp(Sources));
    }

    FString TapePath, Destination, PawnFilter, MeshName, ShotsDir, SearchDirectory;
    TSet<FString> ExportedIndexes;
    TUniquePtr<FArchive> Output;
    FRow Tape;
    TArray<FRow> Frames;
    TArray<double> FrameSeconds;
    TOptional<FVector> SpawnCenter;
    TSet<FKey> Held;
    TSet<int32> CaptureTicks;
    FKey WalkKey = EKeys::LeftControl, SprintKey = EKeys::LeftShift, JumpKey = EKeys::SpaceBar, CycleKey;
    FDelegateHandle Pre, Post;
    TWeakObjectPtr<UWorld> ActiveWorld;
    int32 Tick = 0, Waited = 0, BootFrames = 60, CycleDelay = 0, CycleAttempts = 0;
    int32 SpawnWait = 0;
    double SampledTime = 0.0, SpawnYawDegrees = 0.0;
    bool bSampledTime = false;
    bool bDone = false, bAllowCmc = false, bHeadless = false, bWalkToggle = false, bPreviousWalk = false;
    bool bSelfTest = false, bSelfTestConfigured = false, bCycleStockPawn = false;
    bool bSpawnReached = false;
    bool bExportTraversalIndexes = false;
    bool bRecordTraversalCheckInputs = false;
    bool bPreviousStrafe = false;
};
IMPLEMENT_MODULE(FGaspNativeTrace, GaspNativeTrace)
