# Handoff package

Keep the private `README.md` together with the three companion archives. It links to the branch, runbook, first Jog milestone and relevant Explorer and test-track pull requests.

| File | Contents and use |
|---|---|
| Branch documentation | This directory contains the project history, reproduction runbook, separate chapters for the two Claude sessions, KATA index, references and first Jog milestone. |
| Private `README.md` | Entry point for the recipients. Save it alongside the three archives, then follow the links and extraction instructions. |
| `motion-matching-viewer-en.zip` | Ready-to-run browser snapshot with 82 options and 153 segments. Extract it and run `node serve.mjs 8270` from the extracted directory. Requires Node.js 24. The manifest records the source commit, clip provenance where available and SHA-256 checksums for the viewer files. |
| `motion-matching-dcl-jog-kit-en.zip` | Standard DCL locomotion clips, four Blender/IK turns, root trajectory, the reference `W→S` scenario and two historical Unity captures. The archive preserves relative paths and checksums. Its README identifies the installation directories for `.local` and `.agent-work`. Obtain the source `.blend` and third-party banks separately using the runbook. |
| `motion-matching-kata-en.zip` | English snapshot of 36 KATA issues and 157 comments. Open the extracted `README.md` to browse the decisions and open work. The export retains issue IDs, relationships, statuses and comment timestamps. |

The browser snapshot contains server-ready poses and trajectories. To rebuild the library from source or run the playable SDK7 version, gather the inputs listed in the [runbook](runbook.md). Pin the GASP Explorer build separately.

## Verification and supplementary materials

- We ran the extracted viewer on a separate loopback server. Headless Chrome loaded all 82 options and 153 segments and exercised the available directions and two camera views. The independent review verified SHA-256 checksums for 181 files and confirmed that all 40 GLBs load without external files.
- We built the DCL comparison scene in a temporary directory from the existing inputs, producing six modes and 31 GLBs. We checked the historical `W→S` scenario and its two original Unity captures. A clean-checkout run in a fresh Bevy build still needs to verify player pose and capsule behavior using the [runbook](runbook.md).
- Separate internal context includes the Codex transcript, the Claude LOCOMOTION transcript and the Claude Animation transcript in source log order. Those exports contain conversation text with tool calls, tool responses, attachments and service blocks removed. Review them for private context before sharing.
- The editable Blender 5.2.2 file is `.local/dcl-pivot-ab/authored-refined/DCL_Jog_Authored_Pivot.blend`. It includes nine packed images. Confirm their provenance before distributing that file separately. The DCL kit already contains the exported GLBs and root data.

Confirm the terms for third-party assets and use an internal channel the team can access. The branch carries the documentation. The full viewer snapshot and supplementary conversation exports were prepared separately for review.
