"""Render original Unity images at the native ticks delivered to the real Bevy player."""
import argparse
import bisect
import io
import json
import math
import os
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps


def frame_window(capture):
    folder = capture.parent/'unity'/capture.stem
    output = capture.parent/(capture.stem+'-paired')
    output.mkdir(exist_ok=True)
    rows = [json.loads(line) for line in capture.read_text().splitlines()]
    frames = [r for r in rows if r['type'] == 'frame']
    assert rows[0]['extra']['dt_mode'] == 'real'
    edge = next(r['t'] for i, r in enumerate(frames) if i and
                sum(r['in'][axis]*frames[i-1]['in'][axis] for axis in ('fwd','right')) < 0)
    indices = json.loads((folder/'player-native-ticks.json').read_text())
    assert len(frames) == len(indices)
    views = [(r, tick, frames[i+1]['extra']['stage']['prev_handoff_end'])
             for i,(r,tick) in enumerate(zip(frames,indices)) if i+1 < len(frames) and -.10 <= r['t']-edge <= .85]
    return folder, output, edge, views


def render(capture, folder, output, views, editor):
    lo, hi = views[0][1], views[-1][1]
    trace_file = folder/'trace.json'
    comparison = json.loads(capture.with_suffix('.comparison.json').read_text())
    if comparison['worker']['nativeSource'] == 'pinned fixture':
        trace_file = Path(__file__).resolve().parents[2]/'.local/capture-banks'/(comparison['worker']['nativeHash']+'.trace')
    expected = json.loads(trace_file.read_text())['frames']
    project = Path(__file__).resolve().parents[2]/'.local/emm-capture/Unity'
    subprocess.run([editor,'-batchmode','-job-worker-count','2','-projectPath',str(project),'-executeMethod','EmmExport.Replay',
                    '-parityScenario',str(folder/'actual-input.json'),'-parityOutput',str(output),'-logFile',str(output/'unity.log'),
                    '-emmImageTicks',f'{lo}:{hi}'],cwd=project,check=True,timeout=240)
    captured = json.loads((output/'trace.json').read_text())['frames']
    assert len(captured) > hi
    for tick in range(lo,hi+1):
        a,b = captured[tick], expected[tick]
        assert (output/f'tick-{tick:04}.png').is_file() and a['pose'] == b['pose']
        for joint in ('avatar','bryceLeftToe','bryceRightToe'):
            assert math.dist([a[joint][k] for k in 'xyz'],[b[joint][k] for k in 'xyz']) < .0001


def pair(capture, output, edge, views):
    video = capture.with_suffix('.webm')
    start = json.loads(capture.with_suffix('.video.json').read_text())['startedAt']
    stamps = subprocess.check_output(['ffprobe','-v','error','-select_streams','v','-show_entries',
                                     'frame=best_effort_timestamp_time','-of','csv=p=0',str(video)],text=True)
    pts = [float(t) for t in stamps.splitlines() if t.strip()]
    font = ImageFont.truetype('segoeui.ttf',15)
    gallery = Image.new('RGB',(3*444,((len(views)+2)//3)*197),'#1b2027')
    draw = ImageDraw.Draw(gallery)
    index = []
    for i,(r,tick,sent) in enumerate(views):
        # The next frame records when Bevy handed the previous rendered frame off.
        # Select the nearest recorded canvas PTS; a slow encoder can omit a frame.
        target = (sent-start)/1000
        j = bisect.bisect_left(pts,target)
        j = min(range(max(0,j-1),min(len(pts),j+2)),key=lambda k:abs(pts[k]-target))
        frame_bytes = subprocess.check_output(['ffmpeg','-v','error','-threads','1','-i',str(video),'-vf',f'select=eq(n\\,{j})',
                                               '-frames:v','1','-f','image2pipe','-c:v','png','-'])
        bevy = Image.open(io.BytesIO(frame_bytes)); w,h = bevy.size
        bevy = ImageOps.contain(bevy.crop((int(.23*w),int(.395*h),int(.620*w),int(.795*h))),(254,167),Image.Resampling.LANCZOS)
        unity = ImageOps.contain(Image.open(output/f'tick-{tick:04}.png').crop((145,0,585,480)),(190,167),Image.Resampling.LANCZOS)
        x,y = i%3*444,i//3*197
        gallery.paste(unity,(x+(190-unity.width)//2,y+167-unity.height))
        gallery.paste(bevy,(x+190+(254-bevy.width)//2,y+167-bevy.height))
        draw.text((x+5,y+170),f"{1000*(r['t']-edge):+.0f} ms    Unity {tick} | Bevy {r['i']}",font=font,fill='white')
        index.append(dict(playerFrame=r['i'],nativeTick=tick,playerTime=r['t'],videoFrame=j,videoPts=pts[j],videoTarget=target))
    (output/'pair-map.json').write_text(json.dumps(index,indent=2))
    gallery.save(output/'native-bevy-contact.jpg',quality=91)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('captures',nargs='+',type=Path)
    parser.add_argument('--unity',default=str(Path(os.environ['ProgramFiles'])/'Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe'))
    parser.add_argument('--render-only',action='store_true')
    parser.add_argument('--pair-only',action='store_true')
    args=parser.parse_args()
    for path in args.captures:
        capture = path.resolve()
        folder, output, edge, views = frame_window(capture)
        if not args.pair_only: render(capture, folder, output, views, args.unity)
        if not args.render_only: pair(capture, output, edge, views)
