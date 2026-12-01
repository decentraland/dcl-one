"""Pair original renderer PNGs and Explorer video on the actual scene reply for each render frame."""
import io
import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

def read(path):
    return json.loads(path.read_text())

for trace in map(Path,sys.argv[1:]):
    report=read(trace.with_suffix('.native-render.json'))
    if not report['allSelectionsMatch']:
        raise RuntimeError("Original renderer and native oracle selected different poses")
    samples=report['renderTicks']
    with trace.open() as stream:
        header=json.loads(next(stream))
        frames={r['i']:r for r in map(json.loads,stream) if r['type']=='frame'}
    video=trace.with_suffix('.webm')
    has_video=video.is_file()
    if has_video:
        clock=read(trace.with_suffix('.video.json'))['startedAt']
        pts=[float(f['pts_time']) for f in json.loads(subprocess.check_output([
            'ffprobe','-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=pts_time','-of','json',str(video)]))['frames']]
    offsets=[-.10,0,.10,.20,.30,.45,.60,.80]
    if report['scenario']=='circle-camera':
        offsets=[2.36*i/7 for i in range(8)]
    name='Simple Motion Matching' if report['mode']=='simple' else 'Holden Classic'
    action='360°' if report['scenario']=='circle-camera' else 'D → A' if report['scenario'].startswith('side-') else 'W → S'
    font=ImageFont.truetype('segoeui.ttf',15)
    bold=ImageFont.truetype('segoeuib.ttf',21)
    tile=205
    sheet=Image.new('RGB',(tile*len(offsets),551 if has_video else 305),'#18212b')
    draw=ImageDraw.Draw(sheet)
    draw.text((8,5),name+'   ·   '+action+'   ·   '+report['scenario'],font=bold,fill='white')
    draw.text((8,34),'Native original executable · exact input and selected frame from the Explorer capture',font=font,fill='#c2d2e2')
    if has_video:draw.text((8,303),'DCL in real Bevy · original model and avatars in the same scene',font=font,fill='#c2d2e2')
    def put(img,box,x,y,size):
        w,h=img.size
        crop=img.crop(tuple(round(a*b) for a,b in zip(box,(w,h,w,h))))
        crop.thumbnail(size,Image.Resampling.LANCZOS)
        sheet.paste(crop,(x+(tile-crop.width)//2,y+(size[1]-crop.height)//2))
    for i,offset in enumerate(offsets):
        sample=min(samples,key=lambda r:abs((r['t']-r['edge'])-offset))
        x=tile*i
        source=Image.open(Path(report['dir'])/(str(sample['tick'])+'.png')).convert('RGB')
        put(source,(.27,.12,.73,.99),x,58,(tile-4,206))
        draw.text((x+5,272),f"{(sample['t']-sample['edge'])*1000:+.0f} ms   ·   pose {sample['frame']}",font=font,fill='#f7d893')
        if has_video:
            stage=frames[sample['i']]['extra']['stage']
            at=min(pts,key=lambda t:abs(clock+1000*t-stage['E']))
            cmd=['ffmpeg','-loglevel','error','-ss',str(max(0,at-.0001)),'-i',str(video),'-frames:v','1','-f','image2pipe','-vcodec','png','-']
            image=Image.open(io.BytesIO(subprocess.check_output(cmd))).convert('RGB')
            put(image,(.23,.3,.68,.88),x,328,(tile-4,185))
            draw.text((x+5,520),f"SDK tick {sample['tick']+1-report['warmup']}",font=font,fill='#c2d2e2')
    sheet.save(trace.with_suffix('.paired-turn.jpg'),quality=94)
