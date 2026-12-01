using UnrealBuildTool;

public class GaspNativeTrace : ModuleRules
{
    public GaspNativeTrace(ReadOnlyTargetRules Target) : base(Target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PrivateDependencyModuleNames.AddRange(new[]
        {
            "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput", "Json",
            "Mover", "PoseSearch", "BlendStack", "AnimGraphRuntime", "MotionWarping"
        });
        if (Target.bBuildEditor)
        {
            PrivateDependencyModuleNames.Add("TraceAnalysis");
        }
    }
}
