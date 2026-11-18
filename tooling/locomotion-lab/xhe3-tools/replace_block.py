"""Replace the velocity selection block in animate.rs (lines between two markers)."""
import sys

path = sys.argv[1]
src = open(path, encoding='utf-8').read()
start = src.index("        let (velocity_emote, velocity_move_kind) =\n")
end = src.index("        // play requested emote\n")
new = '''        let jump_speed = time_to_peak.recip() * 0.5;
        let directional_velocity_len =
            (damped_velocity * (Vec3::X + Vec3::Z)).dot(gt.forward().as_vec3());
        let (velocity_emote, velocity_move_kind) = if let Some(kind) = locomotion_kind {
            (
                locomotion_emote(kind, directional_velocity_len, jump_speed, jump_started),
                kind,
            )
        } else if dynamic_state.move_kind == MoveKind::DoubleJump {
            // Set on foreign avatars from rfc4::Movement.jump_count >= 2 (see foreign_dynamics).
            (double_jump_emote(false), MoveKind::DoubleJump)
        } else if dynamic_state.move_kind == MoveKind::Glide {
            // Set on foreign avatars from rfc4::Movement.glide_state in {OPENING_PROP, GLIDING}.
            (glide_emote(), MoveKind::Glide)
        } else if dynamic_state.ground_height > 0.2
            || (dynamic_state.velocity.y > 0.0 && just_jumped)
        {
            let move_kind = if just_jumped {
                MoveKind::Jump
            } else {
                MoveKind::Falling
            };
            (
                jump_emote(
                    jump_speed,
                    dynamic_state.jump_time > time.elapsed_secs_f64() - time.delta_secs_f64(),
                    if !just_jumped { Some(0.1) } else { None },
                ),
                move_kind,
            )
        } else if active_emote.urn == *URN_JUMP && !active_emote.finished {
            (
                ActiveEmote {
                    playback: EmotePlayback {
                        urn: URN_JUMP.clone(),
                        ..Default::default()
                    },
                    speed: 1.5,
                    transition_seconds: 0.1,
                    initial_audio_mark: Some(0.1),
                    ..Default::default()
                },
                dynamic_state.move_kind,
            )
        } else if damped_velocity_len.abs() > 0.1 {
            if damped_velocity_len.abs() <= 2.6 {
                (walk_emote(directional_velocity_len), MoveKind::Walk)
            } else {
                (run_emote(directional_velocity_len), MoveKind::Jog)
            }
        } else {
            (idle_emote(), MoveKind::Idle)
        };

'''
src = src[:start] + new + src[end:]
old_kind = '''            dynamic_state.move_kind = if req.idle {
                MoveKind::Idle
            } else {
                MoveKind::Walk
            };'''
new_kind = '''            dynamic_state.move_kind = match locomotion_kind {
                Some(kind) => kind,
                None if req.idle => MoveKind::Idle,
                None => MoveKind::Walk,
            };'''
assert src.count(old_kind) == 1
src = src.replace(old_kind, new_kind)
open(path, 'w', encoding='utf-8', newline='\n').write(src)
