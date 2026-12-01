#if WITH_EDITOR
FRow DescribeChooserSettings(const FChooserPlayerSettings& Settings)
{
    FRow Result = Row();
    Result->SetNumberField(TEXT("startTime"), Settings.StartTime);
    Result->SetNumberField(TEXT("rate"), Settings.PlaybackRate);
    Result->SetNumberField(TEXT("blendTime"), Settings.BlendTime);
    Result->SetStringField(TEXT("blendOption"), StaticEnum<EAlphaBlendOption>()->GetNameStringByValue(
        static_cast<int64>(Settings.BlendOption)));
    Result->SetBoolField(TEXT("forceLoop"), Settings.bForceLooping);
    Result->SetBoolField(TEXT("mirror"), Settings.bMirror);
    Result->SetBoolField(TEXT("inertial"), Settings.bUseInertialBlend);
    Result->SetBoolField(TEXT("forceBlend"), Settings.bForceBlendTo);
    Result->SetNumberField(TEXT("phaseTolerance"), Settings.MinDeltaTimeToForceBlendTo);
    if (Settings.BlendProfile)
        Result->SetStringField(TEXT("blendProfile"), Settings.BlendProfile->GetPathName());
    FValues Curves;
    for (const FAnimCurveOverride& Curve : Settings.CurveOverrides.Values)
    {
        FRow Item = Row();
        Item->SetStringField(TEXT("name"), Curve.CurveName.ToString());
        Item->SetNumberField(TEXT("value"), Curve.CurveValue);
        AddObject(Curves, MoveTemp(Item));
    }
    Result->SetArrayField(TEXT("curves"), MoveTemp(Curves));
    return Result;
}

void AddMoverStackState(FRow State, const FStructProperty& Property, UAnimInstance* Anim,
    const FAnimNode_BlendStack_Standalone& Stack)
{
    State->SetNumberField(TEXT("maxActiveBlends"), Stack.GetMaxActiveBlends());
    const void* Node = Property.ContainerPtrToValuePtr<void>(Anim);
    for (const TCHAR* Name : {TEXT("PlayerDepthBlendInTimeMultiplier"), TEXT("MaxBlendInTimeToOverrideAnimation")})
        if (const auto* Field = FindFProperty<FFloatProperty>(Property.Struct, Name))
            State->SetNumberField(Name, Field->GetPropertyValue_InContainer(Node));
    if (const auto* Field = FindFProperty<FBoolProperty>(Property.Struct, TEXT("bUseInertialBlend")))
        State->SetBoolField(TEXT("inertialBlend"), Field->GetPropertyValue_InContainer(Node));
    if (const auto* Defaults = FindFProperty<FStructProperty>(Property.Struct, TEXT("DefaultSettings")))
    {
        if (Defaults->Struct == FChooserPlayerSettings::StaticStruct())
        {
            State->SetObjectField(TEXT("chooserDefaults"), DescribeChooserSettings(
                *Defaults->ContainerPtrToValuePtr<FChooserPlayerSettings>(Node)));
        }
    }
}

void AddMoverPlayerState(FRow Entry, const FBlendStackAnimPlayer& Player)
{
    Entry->SetNumberField(TEXT("blendElapsed"), Player.GetCurrentBlendInTime());
    Entry->SetNumberField(TEXT("blendDuration"), Player.GetTotalBlendInTime());
    Entry->SetNumberField(TEXT("activationTime"), Player.GetTimeToActivation());
    Entry->SetNumberField(TEXT("blendProgress"), Player.GetBlendInPercentage());
    Entry->SetNumberField(TEXT("blendWeightCount"), Player.GetBlendInWeightsNum());
    Entry->SetStringField(TEXT("blendOption"), StaticEnum<EAlphaBlendOption>()->GetNameStringByValue(
        static_cast<int64>(Player.GetBlendOption())));
    Entry->SetNumberField(TEXT("accumulatedTime"), Player.GetAccumulatedTime());
    const int32 Count = Player.GetBlendInWeightsNum();
    if (Count > 0)
    {
        TArray<float> Weights;
        Weights.SetNumUninitialized(Count);
        Player.GetBlendInWeights(Weights);
        FValues Encoded;
        for (const float Weight : Weights) AppendNumber(Encoded, Weight);
        Entry->SetArrayField(TEXT("boneBlendWeights"), MoveTemp(Encoded));
    }
}

void AddAnimProbeValue(FRow Entry, const FProperty& Field, const FString& Name, const void* Data)
{
    if (const auto* Boolean = CastField<FBoolProperty>(&Field))
        Entry->SetBoolField(Name, Boolean->GetPropertyValue(Data));
    else if (const auto* Numeric = CastField<FNumericProperty>(&Field))
    {
        const double Value = Numeric->IsFloatingPoint() ? Numeric->GetFloatingPointPropertyValue(Data)
            : static_cast<double>(Numeric->GetSignedIntPropertyValue(Data));
        if (FMath::IsFinite(Value)) Entry->SetNumberField(Name, Value);
    }
    else if (const auto* Enum = CastField<FEnumProperty>(&Field))
        Entry->SetNumberField(Name, Enum->GetUnderlyingProperty()->GetSignedIntPropertyValue(Data));
    else if (const auto* Key = CastField<FNameProperty>(&Field))
        Entry->SetStringField(Name, Key->GetPropertyValue(Data).ToString());
    else if (const auto* Object = CastField<FObjectPropertyBase>(&Field))
        Entry->SetStringField(Name, GetPathNameSafe(Object->GetObjectPropertyValue(Data)));
    else if (const auto* Struct = CastField<FStructProperty>(&Field))
    {
        if (Struct->Struct == TBaseStructure<FTransform>::Get())
            Entry->SetArrayField(Name, TransformValues(*static_cast<const FTransform*>(Data)));
        else if (Struct->Struct == TBaseStructure<FVector>::Get())
            AddVector(Entry, *Name, *static_cast<const FVector*>(Data));
        else if (Struct->Struct == TBaseStructure<FRotator>::Get())
        {
            const auto& R = *static_cast<const FRotator*>(Data);
            AddVector(Entry, *Name, FVector(R.Roll, R.Pitch, R.Yaw));
        }
    }
}

void AddAnimProbeField(FRow Entry, const FProperty& Field, const void* Container)
{
    AddAnimProbeValue(Entry, Field, Field.GetName(), Field.ContainerPtrToValuePtr<void>(Container));
}

bool IsFootRigField(const FString& Name)
{
    return Name.Contains(TEXT("Foot")) || Name.Contains(TEXT("Toe")) || Name.Contains(TEXT("Pin")) ||
        Name.Contains(TEXT("Pelvis")) || Name.Contains(TEXT("Ground")) || Name.Contains(TEXT("Contact")) ||
        Name.Contains(TEXT("Damper")) || Name.Contains(TEXT("Raycast")) || Name.Contains(TEXT("Reset"));
}

void RecordMoverFootRig(FRow Record, UAnimInstance* Anim, bool bDescribe)
{
    if (!Anim) return;
    const IAnimClassInterface* Interface = IAnimClassInterface::GetFromClass(Anim->GetClass());
    if (!Interface) return;
    for (const FStructProperty* Property : Interface->GetAnimNodeProperties())
    {
        if (!Property->Struct->IsChildOf(FAnimNode_ControlRigBase::StaticStruct())) continue;
        const auto* Node = Property->ContainerPtrToValuePtr<FAnimNode_ControlRigBase>(Anim);
        const UControlRig* Rig = Node->GetControlRig();
        if (!Rig || !Rig->GetClass()->GetName().Contains(TEXT("Biped_FootPlacement"))) continue;

        FRow State = Row();
        State->SetStringField(TEXT("rig"), Rig->GetClass()->GetPathName());
        State->SetStringField(TEXT("animInstance"), Anim->GetClass()->GetPathName());
        State->SetStringField(TEXT("node"), Property->GetName());
        FRow Variables = Row();
        for (const FRigVMExternalVariable& Variable : Rig->GetExternalVariables())
        {
            const FProperty* Field = Variable.GetProperty();
            if (!Variable.IsValid() || !Field || !Variable.GetMemory()) continue;
            const FString Name = Variable.GetName().ToString();
            AddAnimProbeValue(Variables, *Field, Name, Variable.GetMemory());
        }
        State->SetObjectField(TEXT("variables"), MoveTemp(Variables));

        FRow Controls = Row();
        FRow Curves = Row();
        if (const URigHierarchy* Hierarchy = Rig->GetHierarchy())
        {
            for (const auto& Key : Hierarchy->GetAllKeys())
            {
                if (Key.Type == ERigElementType::Curve)
                {
                    if (Key.Name == TEXT("contact_l") || Key.Name == TEXT("contact_r") || Key.Name == TEXT("Phase"))
                        Curves->SetNumberField(Key.Name.ToString(), Hierarchy->GetCurveValue(Key));
                    continue;
                }
                const FString Name = Key.Name.ToString();
                if (IsFootRigField(Name) || Key.Type == ERigElementType::Null ||
                    Key.Type == ERigElementType::Control || Key.Name == TEXT("root"))
                {
                    if (Key.Type == ERigElementType::Bone || Key.Type == ERigElementType::Control || Key.Type == ERigElementType::Null)
                        Controls->SetArrayField(Name, TransformValues(Hierarchy->GetGlobalTransform(Key)));
                }
            }
        }
        State->SetObjectField(TEXT("controlsComponent"), MoveTemp(Controls));
        State->SetObjectField(TEXT("inputCurves"), MoveTemp(Curves));

        if (const FRigVMMemoryStorageStruct* Work = Rig->GetWorkMemory())
        {
            const auto& Properties = Work->GetProperties();
            FRow Values = Row();
            FValues Names;
            for (int32 Index = 0; Index < Properties.Num(); ++Index)
            {
                const FProperty* Field = Properties[Index];
                if (!Field) continue;
                const FString Name = Field->GetName();
                if (bDescribe) Names.Add(MakeShared<FJsonValueString>(Name));
                if (IsFootRigField(Name))
                    AddAnimProbeValue(Values, *Field, Name, Work->GetData<uint8>(Index));
            }
            State->SetObjectField(TEXT("work"), MoveTemp(Values));
            if (bDescribe) State->SetArrayField(TEXT("workNames"), MoveTemp(Names));
        }
        Record->SetObjectField(TEXT("footRig"), MoveTemp(State));
        return;
    }
}

void RecordMoverAnimState(FRow Record, UAnimInstance* Anim)
{
    if (!Anim) return;
    FRow State = Row();
    for (TFieldIterator<FProperty> It(Anim->GetClass(), EFieldIteratorFlags::ExcludeSuper); It; ++It)
    {
        const FProperty& Field = **It;
        if (const auto* Struct = CastField<FStructProperty>(&Field))
        {
            if (Struct->Struct == FAnimNode_StateMachine::StaticStruct())
            {
                const FAnimNode_StateMachine* Node = Struct->ContainerPtrToValuePtr<FAnimNode_StateMachine>(Anim);
                State->SetStringField(Field.GetName(), Node->GetCurrentStateName().ToString());
            }
            if (Struct->Struct->IsChildOf(FAnimNode_PoseSearchHistoryCollector_Base::StaticStruct()))
            {
                const auto* Node = Struct->ContainerPtrToValuePtr<FAnimNode_PoseSearchHistoryCollector_Base>(Anim);
                const auto* History = Node->GetPoseHistoryPtr();
                if (!History) continue;
                FValues Poses;
                if (const auto* Indices = History->GetPoseIndicesHistory())
                    for (const auto& Pair : Indices->IndexToTime)
                    {
                        FRow Item = Row();
                        Item->SetStringField(TEXT("database"), GetPathNameSafe(Pair.Key.DatabaseKey.ResolveObjectPtr()));
                        Item->SetNumberField(TEXT("pose"), Pair.Key.PoseIndex);
                        Item->SetNumberField(TEXT("age"), Pair.Value);
                        AddObject(Poses, MoveTemp(Item));
                    }
                State->SetArrayField(Field.GetName() + TEXT("_recentPoses"), MoveTemp(Poses));
            }
        }
        if (!Field.GetName().StartsWith(TEXT("AnimGraphNode_"))) AddAnimProbeField(State, Field, Anim);
    }
    Record->SetObjectField(TEXT("animationState"), MoveTemp(State));
}

void ExportMoverBlendProfiles(const FString& Directory, const USkeletalMeshComponent* Mesh)
{
    if (!Mesh || !Mesh->GetSkeletalMeshAsset()) return;
    USkeleton* Skeleton = Mesh->GetSkeletalMeshAsset()->GetSkeleton();
    if (!Skeleton) return;
    FRow Export = Row();
    FValues Bones;
    for (int32 Bone = 0; Bone < Mesh->GetNumBones(); ++Bone)
        Bones.Add(MakeShared<FJsonValueString>(Mesh->GetBoneName(Bone).ToString()));
    Export->SetArrayField(TEXT("bones"), MoveTemp(Bones));
    FRow Profiles = Row();
    for (const UBlendProfile* Profile : Skeleton->BlendProfiles)
    {
        FRow Item = Row();
        Item->SetStringField(TEXT("mode"), StaticEnum<EBlendProfileMode>()->GetNameStringByValue(
            static_cast<int64>(Profile->GetMode())));
        FValues Scales;
        for (int32 Bone = 0; Bone < Mesh->GetNumBones(); ++Bone)
            AppendNumber(Scales, Profile->GetBoneBlendScale(Mesh->GetBoneName(Bone)));
        Item->SetArrayField(TEXT("scales"), MoveTemp(Scales));
        Profiles->SetObjectField(Profile->GetName(), MoveTemp(Item));
    }
    Export->SetObjectField(TEXT("profiles"), MoveTemp(Profiles));
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    FJsonSerializer::Serialize(Export.ToSharedRef(), Writer);
    FFileHelper::SaveStringToFile(Json, *FPaths::Combine(Directory, TEXT("mover-blend-profiles.json")),
        FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

void ExportMoverEarlyTransitionNotifies(const FString& Directory)
{
    FRow Export = Row();
    for (TObjectIterator<UAnimSequence> It; It; ++It)
    {
        const UAnimSequence& Sequence = **It;
        FValues Notifies;
        for (const FAnimNotifyEvent& Notify : Sequence.Notifies)
        {
            const UAnimNotifyState* State = Notify.NotifyStateClass;
            if (!State || !State->GetClass()->GetName().Contains(TEXT("EarlyTransition"))) continue;
            FRow Item = Row();
            Item->SetNumberField(TEXT("time"), Notify.GetTriggerTime());
            Item->SetNumberField(TEXT("duration"), Notify.GetDuration());
            for (TFieldIterator<FProperty> Field(State->GetClass(), EFieldIteratorFlags::ExcludeSuper); Field; ++Field)
                AddAnimProbeField(Item, **Field, State);
            AddObject(Notifies, MoveTemp(Item));
        }
        if (!Notifies.IsEmpty())
            Export->SetArrayField(Sequence.GetPathName(), MoveTemp(Notifies));
    }
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    FJsonSerializer::Serialize(Export.ToSharedRef(), Writer);
    FFileHelper::SaveStringToFile(Json, *FPaths::Combine(Directory, TEXT("mover-early-transitions.json")),
        FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

void ExportMoverAnimationGraph(const FString& Directory)
{
    UBlueprint* Blueprint = LoadObject<UBlueprint>(nullptr,
        TEXT("/Game/Blueprints/SandboxCharacter_Mover_ABP.SandboxCharacter_Mover_ABP"));
    if (!Blueprint) return;
    FRow Result = Row();
    TArray<UEdGraph*> Graphs;
    Blueprint->GetAllGraphs(Graphs);
    for (const UEdGraph* Graph : Graphs)
    {
        FRow Nodes = Row();
        for (const UEdGraphNode* Node : Graph->Nodes)
        {
            if (!Node) continue;
            FRow Item = Row();
            Item->SetStringField(TEXT("type"), Node->GetClass()->GetName());
            Item->SetStringField(TEXT("title"), Node->GetNodeTitle(ENodeTitleType::ListView).ToString());
            const auto* Paths = FindFProperty<FProperty>(Node->GetClass(), TEXT("Path"));
            if (Paths)
            {
                FString Value;
                const void* Data = Paths->ContainerPtrToValuePtr<void>(Node);
                Paths->ExportTextItem_Direct(Value, Data, nullptr, const_cast<UEdGraphNode*>(Node), PPF_None);
                Item->SetStringField(TEXT("boundProperty"), MoveTemp(Value));
            }
            if (Node->GetClass()->GetName().StartsWith(TEXT("AnimState")))
                for (TFieldIterator<FProperty> It(Node->GetClass(), EFieldIteratorFlags::ExcludeSuper); It; ++It)
                    AddAnimProbeField(Item, **It, Node);
            FValues Pins;
            for (const UEdGraphPin* Pin : Node->Pins)
            {
                if (!Pin) continue;
                FRow Data = Row();
                Data->SetStringField(TEXT("name"), Pin->PinName.ToString());
                Data->SetStringField(TEXT("direction"), Pin->Direction == EGPD_Input ? TEXT("in") : TEXT("out"));
                Data->SetStringField(TEXT("value"), Pin->DefaultValue);
                Data->SetStringField(TEXT("object"), GetPathNameSafe(Pin->DefaultObject));
                FValues Links;
                for (const UEdGraphPin* Link : Pin->LinkedTo)
                    if (Link) Links.Add(MakeShared<FJsonValueString>(
                        Link->GetOwningNode()->GetName() + TEXT(":") + Link->PinName.ToString()));
                Data->SetArrayField(TEXT("links"), MoveTemp(Links));
                AddObject(Pins, MoveTemp(Data));
            }
            Item->SetArrayField(TEXT("pins"), MoveTemp(Pins));
            Nodes->SetObjectField(Node->GetName(), MoveTemp(Item));
        }
        Result->SetObjectField(Graph->GetPathName(), MoveTemp(Nodes));
    }
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    FJsonSerializer::Serialize(Result.ToSharedRef(), Writer);
    FFileHelper::SaveStringToFile(Json, *FPaths::Combine(Directory, TEXT("mover-animation-graph.json")),
        FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

FRow DescribeChooserStruct(const FInstancedStruct& Struct, const UObject* Owner)
{
    FRow Item = Row();
    const UScriptStruct* Type = Struct.GetScriptStruct();
    if (!Type) return Item;
    Item->SetStringField(TEXT("type"), Type->GetName());
    FString Exported;
    Type->ExportText(Exported, Struct.GetMemory(), nullptr, nullptr, PPF_None, const_cast<UObject*>(Owner));
    Item->SetStringField(TEXT("text"), MoveTemp(Exported));
    if (const auto* ObjectChooser = Struct.GetPtr<FObjectChooserBase>())
        if (const UObject* Asset = ObjectChooser->GetReferencedObject())
            Item->SetStringField(TEXT("asset"), Asset->GetPathName());
    return Item;
}

void ExportMoverChooserTables(const FString& Directory, TSet<FString>& ExportedIndexes,
    const TCHAR* RootChooser, const TCHAR* Filename)
{
    if (Directory.IsEmpty()) return;
    FValues Tables;
    for (TObjectIterator<UChooserTable> It; It; ++It)
    {
        const UChooserTable& Table = **It;
        if (Table.GetRootChooser()->GetName() != RootChooser) continue;
        FRow Item = Row();
        Item->SetStringField(TEXT("path"), Table.GetPathName());
#if OBJECT_TRACE_ENABLED
        Item->SetStringField(TEXT("objectId"), LexToString(FObjectTrace::GetObjectId(&Table)));
#endif
        Item->SetObjectField(TEXT("fallback"), DescribeChooserStruct(Table.FallbackResult, &Table));
        FValues Rows, Columns;
        const auto& Results = Table.IsCookedData() ? Table.CookedResults : Table.ResultsStructs;
        for (int32 Index = 0; Index < Results.Num(); ++Index)
        {
            FRow Result = DescribeChooserStruct(Results[Index], &Table);
            Result->SetBoolField(TEXT("disabled"), Table.IsRowDisabled(Index));
            AddObject(Rows, MoveTemp(Result));
        }
        for (const FInstancedStruct& Struct : Table.ColumnsStructs)
        {
            FRow Column = DescribeChooserStruct(Struct, &Table);
            if (const auto* PoseMatch = Struct.GetPtr<FPoseSearchColumn>())
            {
                FValues Databases;
                for (int32 Index = -2; Index < Results.Num(); ++Index)
                {
                    if (Index == -1 || (Index < 0 && !Table.FallbackResult.IsValid()) ||
                        (Index >= 0 && Table.IsRowDisabled(Index))) continue;
                    const UPoseSearchDatabase* Database = PoseMatch->GetDatabase(Index);
                    if (!Database) continue;
                    FRow DatabaseRow = Row();
                    DatabaseRow->SetNumberField(TEXT("row"), Index);
                    DatabaseRow->SetStringField(TEXT("path"), Database->GetPathName());
                    AddObject(Databases, MoveTemp(DatabaseRow));
                    if (!ExportedIndexes.Contains(Database->GetPathName()) &&
                        ExportSearchIndex(*Database, Directory))
                        ExportedIndexes.Add(Database->GetPathName());
                }
                Column->SetArrayField(TEXT("databases"), MoveTemp(Databases));
            }
            AddObject(Columns, MoveTemp(Column));
        }
        Item->SetArrayField(TEXT("rows"), MoveTemp(Rows));
        Item->SetArrayField(TEXT("columns"), MoveTemp(Columns));
        AddObject(Tables, MoveTemp(Item));
    }
    FRow Export = Row();
    Export->SetArrayField(TEXT("tables"), MoveTemp(Tables));
    FString Json;
    const auto Writer = TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Json);
    FJsonSerializer::Serialize(Export.ToSharedRef(), Writer);
    const FString Path = FPaths::Combine(Directory, Filename);
    FFileHelper::SaveStringToFile(Json, *Path, FFileHelper::EEncodingOptions::ForceUTF8WithoutBOM);
}

void ExportMoverChooser(const FString& Directory, TSet<FString>& ExportedIndexes)
{
    ExportMoverChooserTables(Directory, ExportedIndexes, TEXT("CHT_MoverCharacterAnimations_PoseMatch"),
        TEXT("mover-chooser.json"));
    if (FParse::Param(FCommandLine::Get(), TEXT("GaspTraversalIndexes")))
        ExportMoverChooserTables(Directory, ExportedIndexes, TEXT("CHT_TraversalMontages_Mover"),
            TEXT("traversal-chooser.json"));
}

void AddMoverQueryContext(FRow Entry, const UE::PoseSearch::FTraceMotionMatchingStateMessage& Message)
{
    Entry->SetNumberField(TEXT("dt"), Message.DeltaTime);
    Entry->SetNumberField(TEXT("selectedCost"), Message.SearchBestCost);
    Entry->SetNumberField(TEXT("playerTime"), Message.AssetPlayerTime);
    Entry->SetNumberField(TEXT("playrate"), Message.Playrate);
    FValues Histories;
    for (int32 RoleIndex = 0; RoleIndex < Message.PoseHistories.Num(); ++RoleIndex)
    {
        const auto& History = Message.PoseHistories[RoleIndex];
        FRow Item = Row();
        if (Message.Roles.IsValidIndex(RoleIndex))
            Item->SetStringField(TEXT("role"), Message.Roles[RoleIndex].ToString());
        FValues Trajectory;
        for (const auto& Sample : History.GetTrajectory().Samples)
        {
            FValues Values = TransformValues(Sample.GetTransform());
            AppendNumber(Values, Sample.TimeInSeconds);
            Trajectory.Add(MakeShared<FJsonValueArray>(MoveTemp(Values)));
        }
        Item->SetArrayField(TEXT("trajectory"), MoveTemp(Trajectory));
        FValues CurveNames;
        for (const FName& Curve : History.GetCollectedCurves())
            CurveNames.Add(MakeShared<FJsonValueString>(Curve.ToString()));
        Item->SetArrayField(TEXT("curves"), MoveTemp(CurveNames));
        FValues Samples;
        for (int32 Index = 0; Index < History.GetNumEntries(); ++Index)
        {
            const auto& Sample = History.GetEntry(Index);
            FRow Data = Row();
            Data->SetNumberField(TEXT("time"), Sample.AccumulatedSeconds);
            FValues Bones;
            const int32 Count = FMath::Min(Sample.ComponentSpacePositions.Num(), Sample.ComponentSpaceRotations.Num());
            for (int32 Bone = 0; Bone < Count; ++Bone)
                Bones.Add(MakeShared<FJsonValueArray>(TransformValues(FTransform(
                    FQuat(Sample.ComponentSpaceRotations[Bone]), Sample.ComponentSpacePositions[Bone]))));
            Data->SetArrayField(TEXT("bones"), MoveTemp(Bones));
            FValues Curves;
            for (float Value : Sample.CurveValues) AppendNumber(Curves, Value);
            Data->SetArrayField(TEXT("curves"), MoveTemp(Curves));
            AddObject(Samples, MoveTemp(Data));
        }
        Item->SetArrayField(TEXT("samples"), MoveTemp(Samples));
        FValues BoneMap;
        for (const auto& Pair : History.GetBoneToTransformMap())
        {
            FValues Map;
            AppendNumber(Map, Pair.Key);
            AppendNumber(Map, Pair.Value);
            BoneMap.Add(MakeShared<FJsonValueArray>(MoveTemp(Map)));
        }
        Item->SetArrayField(TEXT("boneMap"), MoveTemp(BoneMap));
        AddObject(Histories, MoveTemp(Item));
    }
    Entry->SetArrayField(TEXT("histories"), MoveTemp(Histories));
}

FRow ReadMoverChooserEvent(uint16 RouteId, const UE::Trace::IAnalyzer::FOnEventContext& Context)
{
    const auto& Data = Context.EventData;
    FRow Entry = Row();
    Entry->SetStringField(TEXT("type"), RouteId == 2 ? TEXT("chooser") : TEXT("chooserValue"));
    Entry->SetNumberField(TEXT("time"), Data.GetValue<double>("RecordingTime"));
    Entry->SetStringField(TEXT("chooserId"), LexToString(Data.GetValue<uint64>("ChooserId")));
    Entry->SetStringField(TEXT("animInstance"), LexToString(Data.GetValue<uint64>("OwnerId")));
    FValues Values;
    if (RouteId == 2)
    {
        for (int32 Index : Data.GetArrayView<int32>("SelectedIndices")) AppendNumber(Values, Index);
    }
    else
    {
        FString Field;
        if (!Data.GetString("Key", Field)) Field = TEXT("unknown");
        Entry->SetStringField(TEXT("key"), MoveTemp(Field));
        for (uint8 Byte : Data.GetArrayView<uint8>("Value")) AppendNumber(Values, Byte);
    }
    Entry->SetArrayField(RouteId == 2 ? TEXT("rows") : TEXT("bytes"), MoveTemp(Values));
    return Entry;
}

FRow ReadMoverWarpEvent(uint16 RouteId, const UE::Trace::IAnalyzer::FOnEventContext& Context)
{
    const auto& Data = Context.EventData;
    FString Key;
    if (!Data.GetString("Key", Key)) return {};
    if (Key != TEXT("Previous OrientationAngle Degrees") && Key != TEXT("Actual Orientation Angle Degrees") &&
        Key != TEXT("Target Orientation Angle Degrees") && Key != TEXT("Root Motion Delta Angle Degrees") &&
        Key != TEXT("Locomotion Angle") && Key != TEXT("Root Motion Translation Delta") &&
        Key != TEXT("Root Motion Speed")) return {};

    FRow Entry = Row();
    Entry->SetStringField(TEXT("type"), TEXT("warp"));
    Entry->SetStringField(TEXT("key"), MoveTemp(Key));
    Entry->SetNumberField(TEXT("time"), Data.GetValue<double>("RecordingTime"));
    Entry->SetStringField(TEXT("animInstance"), LexToString(Data.GetValue<uint64>("AnimInstanceId")));
    Entry->SetNumberField(TEXT("node"), Data.GetValue<int32>("NodeId"));
    Entry->SetNumberField(TEXT("frameCounter"), Data.GetValue<uint16>("FrameCounter"));
    if (RouteId == 4)
        Entry->SetNumberField(TEXT("value"), Data.GetValue<float>("Value"));
    else
        AddVector(Entry, TEXT("value"), FVector(Data.GetValue<float>("ValueX"),
            Data.GetValue<float>("ValueY"), Data.GetValue<float>("ValueZ")));
    return Entry;
}
#endif
