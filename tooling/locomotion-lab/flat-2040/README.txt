Flat Unity references re-recorded on the open track of scene 20,40 (sdk7testscenes.dcl.eth on zone; world = scene + 320,640).
Plan, numbers and status: Kata rs22 comment "Перезапись ровных эталонов Unity на 20,40".

make-suites.sh   copies the scenario files of the old references into suites/{h,jump,dj}-{core,rest} (re-run after regenerating)
spawns.tsv       suite, OUT group, spawn (scene 64,0,52, yaw 0 from the scenarios: 52 m free south, 76 north, 64 east/west;
                 recorded run-out of the old references is x -17..+23, z -23..+43)
run-unity.sh     bash run-unity.sh core | rest | all | <regex>; traces -> traces/unity-2040/<group>/unity/
extent.mjs       scripted run-out per scenario (gait speeds 1.5/8/10); trace-extent.mjs: measured run-out of traces

Unity: Decentraland.exe --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40 --windowed-mode --resolution 1920x1080
Animations: build bb3d9496b8 writes no animator state; ANIM=true only leaves the Animator running. Default false.
