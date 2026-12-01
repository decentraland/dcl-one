"""Align the Unity and real Bevy turn captures by input time and recording timestamps."""
import datetime
import io
import json
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

local=Path(__file__).resolve().parents[2]/".local"
for name,native,play,frames in (
    ("EMM",local/"emm-visual-turn",local/"arcade-visual-emm-paired/emm-turn180-full-run-W",
        [(1.48,"02.png"),(1.58,"03.png"),(1.68,"04.png"),(1.8,"05.png"),(2.0,"06.png")]),
    ("Sousa",local/"sousa-skin",local/"arcade-visual-sousa-vrm/sousa-turn180-full-run-W",
        [(i/60,f"visual.jsonl.{i:03}.png") for i in [88,92,98,103,112]]),
):
    with play.with_suffix(".jsonl").open() as f: header=json.loads(f.readline())
    start=datetime.datetime.fromisoformat(header["started_utc"]).timestamp()
    offset=start-json.loads(play.with_suffix(".video.json").read_text())["startedAt"]/1000
    font=ImageFont.truetype("segoeui.ttf",18)
    bold=ImageFont.truetype("segoeuib.ttf",22)
    result=Image.new("RGB",(5*250,575),"#212830")
    draw=ImageDraw.Draw(result)
    runtime="Unity" if name=="EMM" else "Godot"
    draw.text((8,3),name+"  ·  W → S  ·  "+runtime,font=bold,fill="white")
    for k,(time,filename) in enumerate(frames):
        image=Image.open(native/filename).convert("RGB")
        view=image.crop((200,0,535,470)).resize((180,250),Image.Resampling.LANCZOS)
        result.paste(view,(k*250+35,64))
        image=Image.open(io.BytesIO(subprocess.check_output(["ffmpeg","-v","error","-ss",f"{offset+time:.5f}",
            "-i",str(play.with_suffix(".webm")),"-frames:v","1","-vf","scale=800:-2","-f","image2pipe","-c:v","png","-"])))
        view=image.crop((202,157,490,403)).resize((250,214),Image.Resampling.LANCZOS)
        result.paste(view,(k*250,349))
        draw.text((k*250+60,32),f"{time-1.5:+.2f} s",font=font,fill="#f8da90")
    draw.text((8,316),"Bevy Explorer",font=font,fill="white")
    result.save(native/"paired-turn.jpg",quality=91)
