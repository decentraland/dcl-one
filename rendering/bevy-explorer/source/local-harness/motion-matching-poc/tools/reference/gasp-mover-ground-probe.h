#pragma once

#include "Dom/JsonObject.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphPin.h"
#include "Engine/Blueprint.h"
#include "HAL/PlatformMisc.h"
#include "Misc/Paths.h"
#include "Misc/FileHelper.h"
#include "MoveLibrary/MovementUtils.h"
#include "MoverComponent.h"
#include "MoverSimulationTypes.h"
#include "MovementMode.h"
#include "Serialization/JsonSerializer.h"
#include "StructUtils/InstancedStruct.h"
#include "UObject/UnrealType.h"

namespace GaspMotorProbe
{
using FRow = TSharedPtr<FJsonObject>;

inline TArray<TSharedPtr<FJsonValue>> Vector(const FVector& V)
{
    return { MakeShared<FJsonValueNumber>(V.X), MakeShared<FJsonValueNumber>(V.Y), MakeShared<FJsonValueNumber>(V.Z) };
}

inline FRow Properties(const UStruct* Schema, const void* Data)
{
    auto Result = MakeShared<FJsonObject>();
    for (TFieldIterator<FProperty> It(Schema); It; ++It)
    {
        const FProperty* Field = *It;
        const FString Name = Field->GetName();
        const void* Value = Field->ContainerPtrToValuePtr<void>(Data);
        if (const auto* Bool = CastField<FBoolProperty>(Field))
            Result->SetBoolField(Name, Bool->GetPropertyValue(Value));
        else if (const auto* Number = CastField<FNumericProperty>(Field))
        {
            const double N = Number->IsFloatingPoint() ? Number->GetFloatingPointPropertyValue(Value)
                : static_cast<double>(Number->GetSignedIntPropertyValue(Value));
            if (FMath::IsFinite(N)) Result->SetNumberField(Name, N);
        }
        else if (const auto* Enum = CastField<FEnumProperty>(Field))
            Result->SetStringField(Name, Enum->GetEnum()->GetNameStringByValue(Enum->GetUnderlyingProperty()->GetSignedIntPropertyValue(Value)));
        else if (const auto* Key = CastField<FNameProperty>(Field))
            Result->SetStringField(Name, Key->GetPropertyValue(Value).ToString());
        else if (const auto* Struct = CastField<FStructProperty>(Field))
        {
            if (Struct->Struct == TBaseStructure<FVector>::Get())
                Result->SetArrayField(Name, Vector(*static_cast<const FVector*>(Value)));
            else if (Struct->Struct == TBaseStructure<FRotator>::Get())
            {
                const auto& R = *static_cast<const FRotator*>(Value);
                Result->SetArrayField(Name, Vector(FVector(R.Roll, R.Pitch, R.Yaw)));
            }
            else if (Struct->Struct == TBaseStructure<FQuat>::Get())
            {
                const auto& Q = *static_cast<const FQuat*>(Value);
                auto Values = Vector(FVector(Q.X, Q.Y, Q.Z));
                Values.Add(MakeShared<FJsonValueNumber>(Q.W));
                Result->SetArrayField(Name, Values);
            }
            else if (Struct->Struct == FInstancedStruct::StaticStruct())
            {
                const auto& Instance = *static_cast<const FInstancedStruct*>(Value);
                if (Instance.IsValid()) Result->SetObjectField(Instance.GetScriptStruct()->GetName(),
                    Properties(Instance.GetScriptStruct(), Instance.GetMemory()));
            }
        }
    }
    return Result;
}

inline FRow Collection(const FMoverDataCollection& Collection)
{
    auto Result = MakeShared<FJsonObject>();
    for (const auto& Item : Collection.GetDataArray())
    {
        if (Item.IsValid())
            Result->SetObjectField(Item->GetScriptStruct()->GetName(), Properties(Item->GetScriptStruct(), Item.Get()));
    }
    return Result;
}

inline void CaptureGraph(const FString& Path, const FString& Directory)
{
    auto Result = MakeShared<FJsonObject>();
    const UBlueprint* Blueprint = LoadObject<UBlueprint>(nullptr, *Path);
    if (Blueprint)
    {
        TArray<UEdGraph*> Graphs;
        Blueprint->GetAllGraphs(Graphs);
        for (const UEdGraph* Graph : Graphs)
        {
            auto Nodes = MakeShared<FJsonObject>();
            for (const UEdGraphNode* Node : Graph->Nodes)
            {
                if (!Node) continue;
                auto NodeJson = MakeShared<FJsonObject>();
                NodeJson->SetStringField(TEXT("title"), Node->GetNodeTitle(ENodeTitleType::ListView).ToString());
                TArray<TSharedPtr<FJsonValue>> Pins;
                for (const UEdGraphPin* Pin : Node->Pins)
                {
                    if (!Pin) continue;
                    auto PinJson = MakeShared<FJsonObject>();
                    PinJson->SetStringField(TEXT("name"), Pin->PinName.ToString());
                    PinJson->SetStringField(TEXT("type"), Pin->PinType.PinCategory.ToString());
                    PinJson->SetStringField(TEXT("direction"), Pin->Direction == EGPD_Input ? TEXT("in") : TEXT("out"));
                    PinJson->SetStringField(TEXT("value"), Pin->DefaultValue);
                    PinJson->SetStringField(TEXT("object"), GetPathNameSafe(Pin->DefaultObject));
                    TArray<TSharedPtr<FJsonValue>> Links;
                    for (const UEdGraphPin* Link : Pin->LinkedTo)
                    {
                        if (Link) Links.Add(MakeShared<FJsonValueString>(Link->GetOwningNode()->GetName() + TEXT(":") + Link->PinName.ToString()));
                    }
                    PinJson->SetArrayField(TEXT("links"), Links);
                    Pins.Add(MakeShared<FJsonValueObject>(PinJson));
                }
                NodeJson->SetArrayField(TEXT("pins"), Pins);
                Nodes->SetObjectField(Node->GetName(), NodeJson);
            }
            Result->SetObjectField(Graph->GetName(), Nodes);
        }
    }
    FString Serialized;
    const auto Writer = TJsonWriterFactory<>::Create(&Serialized);
    FJsonSerializer::Serialize(Result, Writer);
    FFileHelper::SaveStringToFile(Serialized, *(Directory / (FPaths::GetExtension(Path) + TEXT(".json"))));
}

inline void Add(FRow Record, const UMoverComponent* Mover)
{
    static bool bCapturedGraphs = false;
    if (!bCapturedGraphs)
    {
        bCapturedGraphs = true;
        const FString Directory = FPlatformMisc::GetEnvironmentVariable(TEXT("MM_GASP_MOTOR_GRAPH"));
        if (!Directory.IsEmpty())
        {
            TArray<FString> Blueprints;
            FPlatformMisc::GetEnvironmentVariable(TEXT("MM_GASP_MOTOR_BLUEPRINTS")).ParseIntoArray(Blueprints, TEXT(";"));
            if (Blueprints.IsEmpty())
                Blueprints = {TEXT("/Game/Blueprints/SandboxCharacter_Mover.SandboxCharacter_Mover"),
                    TEXT("/Game/Blueprints/MovementModes/BP_MovementMode_Walking.BP_MovementMode_Walking")};
            for (const FString& Path : Blueprints) CaptureGraph(Path, Directory);
        }
    }
    auto Snapshot = MakeShared<FJsonObject>();
    if (const UBaseMovementMode* Mode = Mover->GetMovementMode())
    {
        Snapshot->SetStringField(TEXT("class"), Mode->GetClass()->GetPathName());
        Snapshot->SetObjectField(TEXT("settings"), Properties(Mode->GetClass(), Mode));
    }
    Snapshot->SetStringField(TEXT("backend"), GetPathNameSafe(Mover->BackendClass.Get()));
    const auto& LastTick = Mover->GetLastTimeStep();
    Snapshot->SetNumberField(TEXT("stepMs"), LastTick.StepMs);
    Snapshot->SetNumberField(TEXT("simulationFrame"), LastTick.ServerFrame);
    Snapshot->SetNumberField(TEXT("simulationTimeMs"), LastTick.BaseSimTimeMs);
    Snapshot->SetObjectField(TEXT("consumed"), Collection(Mover->GetLastInputCmd().InputCollection));
    Snapshot->SetObjectField(TEXT("sync"), Collection(Mover->GetSyncState().SyncStateCollection));
    Record->SetObjectField(TEXT("motor"), Snapshot);
}
}
