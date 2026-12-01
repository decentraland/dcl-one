"""Pair rendered player frames with native and DCL foot heights on the input clock."""
import datetime
import io
import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

local = Path(__file__).resolve().parents[2] / ".local"
font = ImageFont.truetype("segoeui.ttf", 14)
title = ImageFont.truetype("segoeuib.ttf", 20)

for trace in map(Path, sys.argv[1:]):
    with trace.open() as stream:
        header = json.loads(stream.readline())
        rendered = {row["t"]:row for row in map(json.loads,stream) if row["type"]=="frame"}
    meta = json.loads(trace.with_suffix(".video.json").read_text())
    pose_path = local / "feet-parity" / (trace.parent.name+"-"+trace.stem+".json")
    pose = json.loads(pose_path.read_text())
    offset = datetime.datetime.fromisoformat(header["started_utc"]).timestamp()-meta["startedAt"]/1000
    movie = str(trace.with_suffix(".webm"))
    pts = [float(n) for n in subprocess.check_output(["ffprobe","-v","error","-show_entries",
        "frame=best_effort_timestamp_time","-of","csv=p=0",movie],text=True).splitlines() if n]
    # Show each distinct rendered frame in the event window, preserving irregular real-time intervals.
    samples = pose["samples"]
    columns = min(len(samples),4)
    tile_w,tile_h = 330,233
    out = Image.new("RGB", (columns*tile_w,52+((len(samples)+columns-1)//columns)*tile_h),"#17212c")
    draw = ImageDraw.Draw(out)
    name = {"classic":"Holden Classic","simple":"Simple Motion Matching","voxell":"Voxell"}.get(pose["source"],pose["source"])
    action = ("D → A" if header["scenario"].startswith("side-") or header["scenario"]=="voxell-running-turns"
              else "W → D" if "turn90" in header["scenario"] else "W → S" if "turn180" in header["scenario"] else header["scenario"])
    draw.text((10,2),name+"   ·   Real Bevy, keyboard "+action,font=title,fill="white")
    draw.text((10,29),"ToeBase heights in cm, L/R. DCL heights reconstructed from rendered blend. Each tile is one recorded frame.",font=font,fill="#becbd9")
    for i,row in enumerate(samples):
        x,y = (i%columns)*tile_w,52+(i//columns)*tile_h
        t = row["t"]
        epoch = rendered[t]["extra"].get("stage",{}).get("E")
        target = offset+t if epoch is None else (epoch-meta["startedAt"])/1000
        timestamp = min(pts,key=lambda p:abs(p-target))
        cmd = ["ffmpeg","-loglevel","error","-ss",str(max(0,timestamp-.0001)),"-i",movie,
               "-vf","crop=iw*.52:ih*.56:iw*.22:ih*.28,scale=326:178:force_original_aspect_ratio=decrease",
               "-frames:v","1","-f","image2pipe","-vcodec","png","-"]
        image=Image.open(io.BytesIO(subprocess.check_output(cmd))).convert("RGB")
        out.paste(image,(x+(tile_w-image.width)//2,y))
        ms=round((t-pose["edgeSeconds"])*1000)
        draw.text((x+4,y+180),f"{ms:+} ms    Native pose {row['sourceFrame']:.1f}",font=font,fill="#ffe396")
        l,r=row["source"]
        dl,dr=row["presented"]
        draw.text((x+4,y+201),f"Native {100*l:.1f}/{100*r:.1f}    DCL {100*dl:.1f}/{100*dr:.1f}",font=font,fill="#ebf1f9")
    out.save(trace.with_suffix(".turn.jpg"),quality=94)
