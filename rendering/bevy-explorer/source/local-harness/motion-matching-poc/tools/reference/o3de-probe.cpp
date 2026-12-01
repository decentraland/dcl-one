// Runs inside the stock O3DE launcher. Samples after the native animation tick.
#include <AzCore/Component/Component.h>
#include <AzCore/Component/TickBus.h>
#include <AzCore/Module/Module.h>
#include <AzCore/Serialization/SerializeContext.h>
#include <AzFramework/API/ApplicationAPI.h>
#include <Atom/Feature/Utils/FrameCaptureBus.h>
#include <AzFramework/Input/Buses/Requests/InputChannelRequestBus.h>
#include <StartingPointInput/InputEventNotificationBus.h>
#include <Integration/ActorComponentBus.h>
#include <Integration/AnimGraphComponentBus.h>
#include <EMotionFX/Source/Actor.h>
#include <EMotionFX/Source/ActorInstance.h>
#include <EMotionFX/Source/EMotionFXManager.h>
#include <EMotionFX/Source/AnimGraph.h>
#include <EMotionFX/Source/AnimGraphInstance.h>
#include <EMotionFX/Source/Motion.h>
#include <EMotionFX/Source/MotionInstance.h>
#include <EMotionFX/Source/Node.h>
#include <EMotionFX/Source/Skeleton.h>
#include <EMotionFX/Source/TransformData.h>
#include <BlendTreeMotionMatchNode.h>
#include <FeatureTrajectory.h>
#include <MotionMatchingInstance.h>
#include <PoseDataJointVelocities.h>
#include <cstdio>
#include <cstdlib>
#include <array>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <limits>
#include <vector>

namespace Reference
{
    using namespace EMotionFX;
    class Probe final : public AZ::Component, public AZ::TickBus::Handler
    {
    public:
        AZ_COMPONENT(Probe, "{7FBC8C55-2281-419F-BD3F-FE90D9083518}");
        static void Reflect(AZ::ReflectContext* context)
        {
            if (auto sc = azrtti_cast<AZ::SerializeContext*>(context))
                sc->Class<Probe, AZ::Component>()->Version(1);
        }
        void Activate() override
        {
            const char* out = std::getenv("O3DE_MM_RECORD");
            if (out && (m_file = std::fopen(out, "wb")))
            {
                const char* schedule = std::getenv("O3DE_MM_EDGES");
                if (schedule)
                {
                    std::ifstream input(schedule);
                    input >> m_tick >> m_end;
                    Edge edge;
                    while (input >> edge.tick >> edge.x >> edge.y) m_edges.push_back(edge);
                }
                else m_edges = {{0,0,1},{81,1,0},{180,-1,0},{285,0,0}};
                m_queries.open(std::string(out) + ".queries.csv");
                m_queries << std::setprecision(9) << "tick,candidateCount,firstCandidate,bestRow,cost";
                for (int i=0; i<59; ++i) m_queries << ",f" << i;
                m_queries << '\n';
                m_trajectory.open(std::string(out) + ".trajectory.csv");
                m_trajectory << std::setprecision(9) << "tick,range,sample,x,y,z,fx,fy,fz\n";
                if (std::getenv("O3DE_MM_RECORD_RIG"))
                {
                    m_rig.open(std::string(out) + ".rig.csv");
                    m_rig << std::setprecision(9) << "tick,joint,x,y,z,qx,qy,qz,qw\n";
                }
                std::fprintf(m_file, "tick,dt,inputX,inputY,selectedFrame,clipTime,pelvisX,pelvisY,pelvisZ,leftX,leftY,leftZ,rightX,rightY,rightZ,rootX,rootY,goalX,goalY,clip,prevClip,prevTime,blend,blending,listenerX,listenerY,rootFacingX,rootFacingY\n");
                std::fflush(m_file);
                AZ::TickBus::Handler::BusConnect();
            }
        }
        void Deactivate() override
        {
            AZ::TickBus::Handler::BusDisconnect();
            if (m_file)
                std::fclose(m_file);
        }
        int GetTickOrder() override { return AZ::TICK_LAST; }
        bool SaveTree(const std::filesystem::path& dir, const MotionMatching::MotionMatchingData& data)
        {
            const auto& tree = data.GetKdTree();
            std::ofstream nodes(dir / "kd-nodes.csv"), leaves(dir / "kd-frames.u32", std::ios::binary);
            std::ofstream columns(dir / "kd-columns.csv");
            nodes << std::setprecision(9) << "node,left,right,dimension,median,first,count\n";
            columns << "dimension,column\n";
            size_t column = 0, frameOffset = 0;
            for (auto f : data.GetFeaturesInKdTree())
                for (size_t i=0; i<f->GetNumDimensions(); ++i) columns << column++ << ',' << f->GetColumnOffset()+i << '\n';
            auto index = [&](const auto* child) { return child ? int(AZStd::find(tree.m_nodes.begin(), tree.m_nodes.end(), child) - tree.m_nodes.begin()) : -1; };
            for (size_t i=0; i<tree.m_nodes.size(); ++i)
            {
                const auto* n = tree.m_nodes[i];
                nodes << i << ',' << index(n->m_leftNode) << ',' << index(n->m_rightNode) << ',' << n->m_dimension << ',' << n->m_median
                      << ',' << frameOffset << ',' << n->m_frames.size() << '\n';
                for (size_t row : n->m_frames)
                {
                    auto value = uint32_t(row);
                    leaves.write(reinterpret_cast<char*>(&value), sizeof(value));
                }
                frameOffset += n->m_frames.size();
            }
            nodes.close(); leaves.close(); columns.close();
            return nodes.good() && leaves.good() && columns.good();
        }
        void RecordQuery(const MotionMatching::MotionMatchingInstance& mm)
        {
            const auto& data = *mm.GetData();
            const auto& candidates = mm.m_nearestFrames;
            if (!candidates.empty() && mm.m_timeSinceLastFrameSwitch == 0.0f)
            {
                const auto& schema = data.GetFeatureSchema();
                auto trajectory = mm.GetTrajectoryFeature();
                MotionMatching::Feature::FrameCostContext ctx(mm.m_queryVector, data.GetFeatureMatrix());
                size_t best = InvalidIndex;
                float bestCost = std::numeric_limits<float>::infinity();
                for (size_t row : candidates)
                {
                    const auto& frame = data.GetFrameDatabase().GetFrame(row);
                    if (frame.GetSampleTime() >= frame.GetSourceMotion()->GetDuration() - 1.0f) continue;
                    float cost = 0;
                    for (size_t i=0; i<schema.GetNumFeatures(); ++i)
                    {
                        auto feature = schema.GetFeature(i);
                        if (feature != trajectory) cost += feature->CalculateFrameCost(row, ctx) * feature->GetCostFactor();
                    }
                    cost += trajectory->CalculatePastFrameCost(row, ctx) * trajectory->GetPastCostFactor();
                    cost += trajectory->CalculateFutureFrameCost(row, ctx) * trajectory->GetFutureCostFactor();
                    if (cost < bestCost) { best = row; bestCost = cost; }
                }
                m_queries << m_tick << ',' << candidates.size() << ',' << candidates.front() << ',' << best << ',' << bestCost;
                for (float v : mm.m_queryVector.GetData()) m_queries << ',' << v;
                m_queries << '\n';
            }
            auto sample = [&](const char* range, const auto& points)
            {
                size_t i=0;
                for (const auto& point : points)
                {
                    auto p=point.m_position, f=point.m_facingDirection;
                    m_trajectory << m_tick << ',' << range << ',' << i++ << ',' << p.GetX() << ',' << p.GetY() << ',' << p.GetZ()
                                 << ',' << f.GetX() << ',' << f.GetY() << ',' << f.GetZ() << '\n';
                }
            };
            sample("past", mm.GetTrajectoryQuery().GetPastControlPoints());
            sample("future", mm.GetTrajectoryQuery().GetFutureControlPoints());
        }
        static void DriveInput(const char* event, float next, float previous)
        {
            using namespace StartingPointInput;
            const InputEventNotificationId id(event);
            // Inject at the stock InputBindings output. The native ScriptCanvas
            // gets the same multiplier as the hardware thumbstick mapping.
            if (next != 0.f || previous != 0.f)
            {
                auto callback = next == 0.f ? &InputEventNotifications::OnReleased :
                    (previous == 0.f ? &InputEventNotifications::OnPressed : &InputEventNotifications::OnHeld);
                InputEventNotificationBus::Event(id, callback, next * 6.f);
            }
        }
        static std::array<float, 10> TransformValues(const Transform& local)
        {
            const auto& p = local.m_position;
            const auto& r = local.m_rotation;
            const auto& s = local.m_scale;
            return {p.GetX(), p.GetY(), p.GetZ(), r.GetX(), r.GetY(), r.GetZ(), r.GetW(), s.GetX(), s.GetY(), s.GetZ()};
        }
        bool SaveMotions(const std::filesystem::path& dir, const MotionMatching::FrameDatabase& database, ActorInstance* actor)
        {
            std::ofstream joints(dir / "rig.csv"), clips(dir / "clips.csv"), samples(dir / "local-poses.f32", std::ios::binary);
            joints << std::setprecision(9) << "joint,parent,name,tx,ty,tz,qx,qy,qz,qw,sx,sy,sz\n";
            clips << std::setprecision(9) << "motion,name,first,count,duration\n";
            const auto skeleton = actor->GetActor()->GetSkeleton();
            const auto bind = actor->GetTransformData()->GetBindPose();
            for (size_t index = 0; index < skeleton->GetNumNodes(); ++index)
            {
                auto node = skeleton->GetNode(index);
                joints << index << ',' << (node->GetParentIndex() == InvalidIndex ? -1 : int(node->GetParentIndex())) << ',' << node->GetName();
                for (float value : TransformValues(bind->GetLocalSpaceTransform(index))) joints << ',' << value;
                joints << '\n';
            }
            Pose pose;
            pose.LinkToActorInstance(actor);
            pose.InitFromBindPose(actor);
            size_t first = 0, motionIndex = 0;
            for (const auto source : database.GetUsedMotions())
            {
                float duration = source->GetDuration();
                const size_t count = size_t(std::ceil(double(duration) * 30.0)) + 1;
                clips << motionIndex++ << ',' << source->GetName() << ',' << first << ',' << count << ',' << duration << '\n';
                MotionMatching::Frame sampler(0, const_cast<Motion*>(source), 0.0f, false);
                for (size_t sample = 0; sample < count; ++sample)
                {
                    sampler.SamplePose(&pose, AZ::GetMin(float(sample / 30.0), duration));
                    for (size_t index = 0; index < skeleton->GetNumNodes(); ++index)
                    {
                        auto values = TransformValues(pose.GetLocalSpaceTransform(index));
                        samples.write(reinterpret_cast<const char*>(values.data()), sizeof(values));
                    }
                }
                first += count;
            }
            joints.close(); clips.close(); samples.close();
            return joints.good() && clips.good() && samples.good();
        }
        bool SaveGapFeatures(const std::filesystem::path& dir, const MotionMatching::MotionMatchingInstance& mm, ActorInstance* actor)
        {
            auto& data = *mm.GetData();
            const auto& database = data.GetFrameDatabase();
            const auto& schema = data.GetFeatureSchema();
            auto* trajectory = mm.GetTrajectoryFeature();
            auto& pool = GetEMotionFX().GetThreadData(actor->GetThreadIndex())->GetPosePool();
            MotionMatching::QueryVector query;
            query.Resize(data.GetFeatureMatrix().cols());
            std::ofstream out(dir / "pose-gap-features.csv");
            out << std::setprecision(9) << "dense";
            for (int i = 44; i < 59; ++i) out << ",f" << i;
            out << '\n';
            size_t first = 0;
            Pose pose;
            pose.LinkToActorInstance(actor);
            pose.InitFromBindPose(actor);
            for (const auto source : database.GetUsedMotions())
            {
                auto* motion = const_cast<Motion*>(source);
                const float duration = motion->GetDuration();
                const size_t count = size_t(std::ceil(double(duration) * 30.0)) + 1;
                std::vector<bool> searchable(count);
                for (const auto& frame : database.GetFrames())
                    if (frame.GetSourceMotion() == motion)
                        searchable[static_cast<size_t>(std::lround(frame.GetSampleTime() * 30.0))] = true;
                MotionMatching::Frame sampler(0, motion, 0.0f, false);
                for (size_t i = 0; i < count; ++i)
                {
                    if (searchable[i]) continue;
                    const float time = AZ::GetMin(float(i / 30.0), duration);
                    sampler.SamplePose(&pose, time);
                    auto* velocities = pose.GetAndPreparePoseData<MotionMatching::PoseDataJointVelocities>(actor);
                    velocities->CalculateVelocity(actor, pool, motion, time, trajectory->GetRelativeToNodeIndex());
                    MotionMatching::Feature::QueryVectorContext context(pose, mm.GetTrajectoryQuery());
                    context.m_featureTransformer = data.GetFeatureTransformer();
                    for (size_t j = 0; j < schema.GetNumFeatures(); ++j)
                        if (schema.GetFeature(j) != trajectory) schema.GetFeature(j)->FillQueryVector(query, context);
                    out << first + i;
                    for (int j = 44; j < 59; ++j) out << ',' << query.GetData()[j];
                    out << '\n';
                }
                first += count;
            }
            out.close();
            return out.good();
        }
        bool SaveDatabase(const MotionMatching::MotionMatchingData& data, ActorInstance* actor)
        {
            auto dir = std::filesystem::path(std::getenv("O3DE_MM_EXPORT"));
            auto matrixFile = std::fopen((dir / "match-features.f32").string().c_str(), "wb");
            auto frameFile = std::fopen((dir / "match-frames.csv").string().c_str(), "wb");
            if (!matrixFile || !frameFile)
            {
                if (matrixFile) std::fclose(matrixFile);
                if (frameFile) std::fclose(frameFile);
                return false;
            }
            const auto& matrix = data.GetFeatureMatrix();
            const auto& database = data.GetFrameDatabase();
            const auto& motions = database.GetUsedMotions();
            std::fprintf(frameFile, "row,motion,time\n");
            const auto& frames = database.GetFrames();
            bool success = matrix.rows() == frames.size();
            for (size_t row = 0; row < frames.size() && success; ++row)
            {
                const auto& frame = frames[row];
                const auto found = AZStd::find(motions.begin(), motions.end(), frame.GetSourceMotion());
                success = found != motions.end() &&
                    std::fprintf(frameFile, "%zu,%zu,%.9g\n", row, size_t(found - motions.begin()), frame.GetSampleTime()) > 0 &&
                    std::fwrite(&matrix(row, 0), sizeof(float), matrix.cols(), matrixFile) == matrix.cols();
            }
            const int frameStatus = std::fclose(frameFile);
            const int matrixStatus = std::fclose(matrixFile);
            return success && frameStatus == 0 && matrixStatus == 0 && SaveTree(dir, data) && SaveMotions(dir, database, actor);
        }
        void OnTick(float delta, AZ::ScriptTimePoint) override
        {
            using namespace EMotionFX::Integration;
            bool sampled = false;
            ActorInstance* sampledActor = nullptr;
            ActorComponentRequestBus::EnumerateHandlers([&](ActorComponentRequests* actor)
            {
                ActorInstance* instance = actor->GetActorInstance();
                if (!instance || !instance->GetAnimGraphInstance())
                    return true;
                auto graph = instance->GetAnimGraphInstance();
                for (size_t n = 0; n < graph->GetAnimGraph()->GetNumNodes(); ++n)
                {
                    auto node = graph->GetAnimGraph()->GetNode(n);
                    if (node->RTTI_GetType() != AZ::Uuid::CreateString("{1DC80DCD-6536-4950-9260-A4615C03E3C5}"))
                        continue;
                    auto unique = static_cast<MotionMatching::BlendTreeMotionMatchNode::UniqueData*>(graph->GetUniqueObjectData(node->GetObjectIndex()));
                    if (!unique || !unique->m_instance)
                        continue;
                    const auto mm = unique->m_instance;
                    if (!m_started && std::getenv("O3DE_MM_EXPORT") &&
                        !(SaveGapFeatures(std::getenv("O3DE_MM_EXPORT"), *mm, instance) && SaveDatabase(*mm->GetData(), instance)))
                        return false;
                    m_started = true;
                    sampledActor = instance;
                    std::fprintf(m_file, "%d,%.9g,%.3f,%.3f,%zu,%.9g", m_tick, delta, m_x, m_y,
                        mm->GetLowestCostFrameIndex(), mm->GetNewMotionTime());
                    for (const char* name : { "C_pelvis_JNT", "L_foot_JNT", "R_foot_JNT" })
                    {
                        auto pose = actor->GetJointTransform(actor->GetJointIndexByName(name), Space::WorldSpace).GetTranslation();
                        std::fprintf(m_file, ",%.9g,%.9g,%.9g", pose.GetX(), pose.GetY(), pose.GetZ());
                    }
                    auto root = instance->GetWorldSpaceTransform().m_position;
                    if (m_rig.is_open())
                    {
                        const auto* skeleton = instance->GetActor()->GetSkeleton();
                        for (size_t j = 0; j < skeleton->GetNumNodes(); ++j)
                        {
                            const auto joint = actor->GetJointTransform(AZ::u32(j), Space::WorldSpace);
                            const auto p = joint.GetTranslation();
                            const auto q = joint.GetRotation();
                            m_rig << m_tick << ',' << j << ',' << p.GetX()-root.GetX() << ','
                                  << p.GetY()-root.GetY() << ',' << p.GetZ() << ',' << q.GetX() << ','
                                  << q.GetY() << ',' << q.GetZ() << ',' << q.GetW() << '\n';
                        }
                    }
                    AZ::Vector3 goal = AZ::Vector3::CreateZero();
                    AnimGraphComponentRequestBus::EventResult(goal, instance->GetEntityId(),
                        &AnimGraphComponentRequests::GetNamedParameterVector3, "GoalPos");
                    const auto& motions=mm->GetData()->GetFrameDatabase().GetUsedMotions();
                    auto clipIndex = [&](MotionInstance* i) { return i && i->GetMotion() ? int(AZStd::find(motions.begin(),motions.end(),i->GetMotion())-motions.begin()) : -1; };
                    auto previous=mm->m_prevMotionInstance;
                    using namespace StartingPointInput;
                    auto forward = instance->GetWorldSpaceTransform().m_rotation.TransformVector(AZ::Vector3::CreateAxisY());
                    std::fprintf(m_file, ",%.9g,%.9g,%.9g,%.9g,%d,%d,%.9g,%.9g,%d,%d,%d,%.9g,%.9g\n", root.GetX(), root.GetY(), goal.GetX(), goal.GetY(),
                        clipIndex(mm->m_motionInstance),clipIndex(previous),previous ? previous->GetCurrentTime() : 0.f,mm->m_blendWeight,mm->m_blending,
                        int(InputEventNotificationBus::HasHandlers(InputEventNotificationId("MoveX"))),
                        int(InputEventNotificationBus::HasHandlers(InputEventNotificationId("MoveY"))), forward.GetX(), forward.GetY());
                    RecordQuery(*mm);
                    std::fflush(m_file);
                    sampled = true;
                    return false;
                }
                return true;
            });
            if (!sampled)
                return;
            if (std::getenv("O3DE_MM_SCREENSHOTS") && m_tick >= 82 && m_tick <= 158 && (m_tick - 82) % 2 == 0)
            {
                const auto path = AZStd::string::format("%s.tick%03d.png", std::getenv("O3DE_MM_RECORD"), m_tick);
                AZ::Render::FrameCaptureRequestBus::Broadcast(&AZ::Render::FrameCaptureRequests::CaptureScreenshot, path);
            }
            ++m_tick;
            // Stock controllable prefab binds MoveX/Y to the left analog stick.
            const float previousX = m_x, previousY = m_y;
            while (m_edgeIndex < m_edges.size() && m_edges[m_edgeIndex].tick <= m_tick)
            {
                m_x = m_edges[m_edgeIndex].x; m_y = m_edges[m_edgeIndex].y;
                ++m_edgeIndex;
            }
            if (std::getenv("O3DE_MM_GRAPH_INPUT"))
            {
                auto goal = sampledActor->GetWorldSpaceTransform().m_position + AZ::Vector3(m_x * 6.f, m_y * 6.f, 0.f);
                AnimGraphComponentRequestBus::Event(sampledActor->GetEntityId(),
                    &AnimGraphComponentRequests::SetNamedParameterVector3, "GoalPos", goal);
            }
            else
            {
                DriveInput("MoveX", m_x, previousX);
                DriveInput("MoveY", m_y, previousY);
            }
            using namespace AzFramework;
            if (m_tick == m_end)
                ApplicationRequests::Bus::Broadcast(&ApplicationRequests::ExitMainLoop);
        }
    private:
        FILE* m_file = nullptr;
        std::ofstream m_queries, m_trajectory, m_rig;
        int m_tick = -60;
        int m_end = 330;
        struct Edge { int tick; float x, y; };
        std::vector<Edge> m_edges;
        size_t m_edgeIndex = 0;
        bool m_started = false;
        float m_x = 0, m_y = 0;
    };
    class Module final : public AZ::Module
    {
    public:
        AZ_RTTI(Module, "{7DCE08E7-B7D9-46BF-8253-95CE8AE53644}", AZ::Module);
        AZ_CLASS_ALLOCATOR(Module, AZ::SystemAllocator);
        Module() { m_descriptors.push_back(Probe::CreateDescriptor()); }
        AZ::ComponentTypeList GetRequiredSystemComponents() const override { return { azrtti_typeid<Probe>() }; }
    };
}
AZ_DECLARE_MODULE_CLASS(Gem_MotionReferenceProbe, Reference::Module)
