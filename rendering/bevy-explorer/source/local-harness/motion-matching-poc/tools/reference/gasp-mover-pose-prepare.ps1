param(
    [Parameter(Mandatory)][string]$SourceProject,
    [string]$ProbeDirectory = '.local/night-gasp/mover-live-pose/project',
    [string]$Unreal = 'C:/Program Files/Epic Games/UE_5.8',
    [string]$AutoSdk = '.local/night-gasp/autosdk'
)

$ErrorActionPreference = 'Stop'
$source = Get-Item -LiteralPath $SourceProject
if ($source.Extension -ne '.uproject') { throw 'Pass a source .uproject.' }
$probe = New-Item -ItemType Directory -Force -Path $ProbeDirectory
if ($source.DirectoryName -eq $probe.FullName) { throw 'Use an isolated probe directory.' }
$project = Join-Path $probe.FullName $source.Name
Copy-Item -LiteralPath $source.FullName -Destination $project -Force
foreach ($directory in @('Config', 'Build')) {
    $item = Join-Path $source.DirectoryName $directory
    if (Test-Path -LiteralPath $item -PathType Container) {
        Copy-Item -LiteralPath $item -Destination $probe.FullName -Recurse -Force
    }
}
$content = Join-Path $probe.FullName 'Content'
if (!(Test-Path -LiteralPath $content)) {
    New-Item -ItemType Junction -Path $content -Target (Join-Path $source.DirectoryName 'Content') | Out-Null
}
$plugins = New-Item -ItemType Directory -Force -Path (Join-Path $probe.FullName 'Plugins/GaspNativeTrace')
Copy-Item -Path (Join-Path $PSScriptRoot 'gasp-native/*') -Destination $plugins.FullName -Recurse -Force

function Replace-Unique([string]$Text, [string]$Needle, [string]$Replacement) {
    $first = $Text.IndexOf($Needle, [StringComparison]::Ordinal)
    if ($first -lt 0 -or $Text.IndexOf($Needle, $first + $Needle.Length, [StringComparison]::Ordinal) -ge 0) {
        throw "Expected a unique upstream probe hook for $Needle."
    }
    return $Text.Replace($Needle, $Replacement)
}

$module = Join-Path $plugins.FullName 'Source/GaspNativeTrace'
$codeFile = Join-Path $module 'Private/GaspNativeTrace.cpp'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'gasp-mover-pose-probe.inl') -Destination (Join-Path $module 'Private/GaspMoverPoseProbe.inl') -Force
$code = [IO.File]::ReadAllText($codeFile).Replace("`r`n", "`n")
$code = Replace-Unique $code '#include "MoverSimulationTypes.h"' @'
#include "MoverSimulationTypes.h"
#include "Animation/AnimNode_StateMachine.h"
#include "Animation/AnimNotifies/AnimNotifyState.h"
#include "Animation/AnimSequence.h"
#include "Animation/BlendProfile.h"
#include "AnimNode_ControlRigBase.h"
#include "Chooser.h"
#include "ChooserTypes.h"
#include "ControlRig.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphPin.h"
#include "Engine/Blueprint.h"
#include "PoseSearch/AnimNode_PoseSearchHistoryCollector.h"
#include "PoseSearch/Chooser/PoseSearchChooserColumn.h"
#include "PoseSearch/PoseSearchFeatureChannel_Curve.h"
#include "Rigs/RigHierarchy.h"
#include "RigVMCore/RigVMMemoryStorageStruct.h"
#include "UObject/UObjectIterator.h"
'@
$code = Replace-Unique $code 'class FGaspQueryAnalyzer final' @'
bool ExportSearchIndex(const UPoseSearchDatabase& Database, const FString& Directory);
#include "GaspMoverPoseProbe.inl"

class FGaspQueryAnalyzer final
'@
$code = Replace-Unique $code 'Entry->SetNumberField(TEXT("interruptMode"), static_cast<int32>(Message.InterruptMode));' @'
Entry->SetNumberField(TEXT("interruptMode"), static_cast<int32>(Message.InterruptMode));
            AddMoverQueryContext(Entry, Message);
'@
$code = Replace-Unique $code 'Context.InterfaceBuilder.RouteEvent(1, "PoseSearch", "MotionMatchingState3");' @'
Context.InterfaceBuilder.RouteEvent(1, "PoseSearch", "MotionMatchingState3");
        Context.InterfaceBuilder.RouteEvent(2, "Chooser", "ChooserEvaluation2");
        Context.InterfaceBuilder.RouteEvent(3, "Chooser", "ChooserValue");
        if (FParse::Param(FCommandLine::Get(), TEXT("GaspWarpTrace")))
        {
            Context.InterfaceBuilder.RouteEvent(4, "Animation", "AnimNodeValueFloat");
            Context.InterfaceBuilder.RouteEvent(5, "Animation", "AnimNodeValueVector");
        }
'@
$code = Replace-Unique $code 'Message.Input(FPoseSearchCustomVersion::AddedInterruptModeToDebugger, Context.EventData.GetArrayView<uint8>("Data"));' @'
if (RouteId >= 2 && RouteId <= 5)
        {
            const FRow Entry = RouteId <= 3 ? ReadMoverChooserEvent(RouteId, Context) : ReadMoverWarpEvent(RouteId, Context);
            if (!Entry) return true;
            FString Line;
            const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Line);
            FJsonSerializer::Serialize(Entry.ToSharedRef(), Writer);
            Json += Line;
            Json.AppendChar(TEXT('\n'));
            return true;
        }
        Message.Input(FPoseSearchCustomVersion::AddedInterruptModeToDebugger, Context.EventData.GetArrayView<uint8>("Data"));
'@
$code = Replace-Unique $code 'void DescribeSample(FRow Object, const TChannel& Channel)' @'
void DescribeSample(FRow Object, const TChannel& Channel, const UPoseSearchSchema& Schema)
'@
$code = Replace-Unique $code 'Object->SetBoolField(TEXT("defaultBoneIsRoot"), Channel.bDefaultWithRootBone);' @'
Object->SetBoolField(TEXT("defaultBoneIsRoot"), Channel.bDefaultWithRootBone);
    Object->SetBoolField(TEXT("blueprintOverride"), Channel.bUseBlueprintQueryOverride);
    if (const USkeleton* Skeleton = Schema.GetSkeleton(Channel.SampleRole))
        Object->SetNumberField(TEXT("boneIndex"), Skeleton->GetReferenceSkeleton().FindBoneIndex(Channel.Bone.BoneName));
    if (const USkeleton* Skeleton = Schema.GetSkeleton(Channel.OriginRole))
        Object->SetNumberField(TEXT("originBoneIndex"), Skeleton->GetReferenceSkeleton().FindBoneIndex(Channel.OriginBone.BoneName));
'@
$code = Replace-Unique $code 'Schema->IterateChannels([&Channels]' 'Schema->IterateChannels([&Channels, Schema]'
foreach ($channelType in @('Position', 'Velocity', 'Heading')) {
    $code = Replace-Unique $code "DescribeSample(Entry, *$channelType);" "DescribeSample(Entry, *$channelType, *Schema);"
}
$code = Replace-Unique $code 'AddObject(Channels, MoveTemp(Entry));' @'
if (const auto* Curve = Cast<UPoseSearchFeatureChannel_Curve>(Channel))
            {
                Entry->SetStringField(TEXT("curve"), Curve->CurveName.ToString());
                Entry->SetStringField(TEXT("role"), Curve->SampleRole.ToString());
                Entry->SetNumberField(TEXT("sampleTime"), Curve->SampleTimeOffset);
                Entry->SetBoolField(TEXT("blueprintOverride"), Curve->bUseBlueprintQueryOverride);
                Entry->SetStringField(TEXT("pose"), StaticEnum<EInputQueryPose>()->GetNameStringByValue(
                    static_cast<int64>(Curve->InputQueryPose)));
            }
            AddObject(Channels, MoveTemp(Entry));
'@
$code = Replace-Unique $code 'Meta->SetNumberField(TEXT("sampleHz"), Schema->SampleRate);' @'
Meta->SetNumberField(TEXT("sampleHz"), Schema->SampleRate);
    Meta->SetNumberField(TEXT("continuingCostBias"), Database.ContinuingPoseCostBias);
    Meta->SetStringField(TEXT("searchMode"), StaticEnum<EPoseSearchMode>()->GetNameStringByValue(
        static_cast<int64>(Database.PoseSearchMode)));
'@
$code = Replace-Unique $code 'Exported->SetBoolField(TEXT("mirrored"), Entry.IsMirrored());' @'
Exported->SetBoolField(TEXT("mirrored"), Entry.IsMirrored());
        Exported->SetBoolField(TEXT("loop"), Entry.IsLooping());
        Exported->SetNumberField(TEXT("realTimeFactor"), Entry.GetToRealTimeFactor());
        Exported->SetBoolField(TEXT("disableReselection"), Entry.IsDisableReselection());
        Exported->SetNumberField(TEXT("sourceIndex"), Entry.GetSourceAssetIdx());
        AddVector(Exported, TEXT("blendParameters"), Entry.GetBlendParameters());
        if (const auto* Animation = Cast<UAnimationAsset>(Asset))
            Exported->SetNumberField(TEXT("playLength"), Animation->GetPlayLength());
'@
$code = Replace-Unique $code 'State->SetStringField(TEXT("kind"), Property->Struct->GetName());' @'
State->SetStringField(TEXT("kind"), Property->Struct->GetName());
#if WITH_EDITOR
        AddMoverStackState(State, *Property, Anim, Stack);
#endif
'@
$code = Replace-Unique $code 'Entry->SetNumberField(TEXT("blendInWeight"), Player.GetBlendInWeight());' @'
Entry->SetNumberField(TEXT("blendInWeight"), Player.GetBlendInWeight());
#if WITH_EDITOR
            AddMoverPlayerState(Entry, Player);
#endif
'@
$code = Replace-Unique $code 'for (FKey HeldKey : Held) PC->InputKey' @'
#if WITH_EDITOR
            if (Mover && !SearchDirectory.IsEmpty())
            {
                ExportMoverChooser(SearchDirectory, ExportedIndexes);
                ExportMoverAnimationGraph(SearchDirectory);
                ExportMoverBlendProfiles(SearchDirectory, Mesh);
                ExportMoverEarlyTransitionNotifies(SearchDirectory);
            }
#endif
            for (FKey HeldKey : Held) PC->InputKey
'@
$code = Replace-Unique $code 'RecordAllStacks(Pawn, Record);' @'
RecordAllStacks(Pawn, Record);
#if WITH_EDITOR
            if (Mover && !SearchDirectory.IsEmpty()) RecordMoverAnimState(Record, Mesh->GetAnimInstance());
            if (Mover && FParse::Param(FCommandLine::Get(), TEXT("GaspFootRig")))
            {
                RecordMoverFootRig(Record, Mesh->GetAnimInstance(), Tick == 0);
                RecordMoverFootRig(Record, Mesh->GetPostProcessInstance(), Tick == 0);
                for (UAnimInstance* Linked : static_cast<const USkeletalMeshComponent*>(Mesh)->GetLinkedAnimInstances())
                    RecordMoverFootRig(Record, Linked, Tick == 0);
            }
#if OBJECT_TRACE_ENABLED
            Record->SetNumberField(TEXT("recordingTime"), FObjectTrace::GetWorldElapsedTime(World));
#endif
#endif
'@
[IO.File]::WriteAllText($codeFile, $code)

$buildFile = Join-Path $module 'GaspNativeTrace.Build.cs'
$buildCode = [IO.File]::ReadAllText($buildFile)
[IO.File]::WriteAllText($buildFile, (Replace-Unique $buildCode '"Mover", "PoseSearch", "BlendStack"' '"Mover", "PoseSearch", "Chooser", "BlendStack", "ControlRig", "RigVM"'))
$descriptor = Join-Path $plugins.FullName 'GaspNativeTrace.uplugin'
$plugin = Get-Content -Raw -LiteralPath $descriptor | ConvertFrom-Json
$plugin.Plugins += @(@{ Name = 'Chooser'; Enabled = $true }, @{ Name = 'ControlRig'; Enabled = $true }, @{ Name = 'RigVM'; Enabled = $true })
$plugin | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $descriptor -Encoding utf8

$build = Join-Path $Unreal 'Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.exe'
$logs = New-Item -ItemType Directory -Force -Path (Join-Path $probe.FullName 'Saved/Logs')
$priorSdkRoot = $env:UE_SDKS_ROOT
try {
    $env:UE_SDKS_ROOT = (Resolve-Path -LiteralPath $AutoSdk).Path
    & $build UnrealEditor Win64 Development "-Project=$project" -WaitMutex -NoHotReload -NoEngineChanges -NoUBA -NoXGE -MaxParallelActions=2 "-Log=$($logs.FullName)/GaspMoverPose-Build.log"
    if ($LASTEXITCODE -ne 0) { throw "UnrealBuildTool exited with status $LASTEXITCODE." }
} finally {
    $env:UE_SDKS_ROOT = $priorSdkRoot
}
