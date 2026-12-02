"""Draw common-scale native GASP and DCL mesh silhouettes and joint overlays from spatial-review.mjs."""
from array import array
import json
from pathlib import Path
import sys

from PIL import Image, ImageChops, ImageDraw, ImageFont

DATA = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / ".local/spatial-review"
meta = json.loads((DATA / "spatial-review.json").read_text())
NATIVE, DCL = "gasp-full", "dcl-gasp-full"
COLORS = {NATIVE: "#5ce0d4", DCL: "#ff9761"}
W, H, COLUMN, ROW, HEADER, LEFT = 1920, 1490, 360, 427, 144, 99
PPM = 194
bg = "#131a22"

def font(size, bold=False):
    for name in (("segoeuib.ttf" if bold else "segoeui.ttf"), "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default(size=size)

def triples(data):
    return zip(data[::3], data[1::3], data[2::3])

def binary(name, fmt):
    values = array(fmt)
    values.frombytes((DATA / name).read_bytes())
    if sys.byteorder != "little":
        values.byteswap()
    return values

chains = [["hips", "neck", "head"]]
for side in ("Left", "Right"):
    chains.append(["neck", side+"Arm", side+"ForeArm", side+"Hand"])
    chains.append(["hips", side+"UpLeg", side+"Leg", side+"Foot", side+"ToeBase"])

indices = {rig: list(triples(binary(rig+".indices", "I"))) for rig in (NATIVE,DCL)}
for take, native in meta["rigs"][NATIVE].items():
    image = Image.new("RGB",(W,H),bg)
    draw = ImageDraw.Draw(image)
    draw.text((40,21),take,font=font(37,True),fill="#f3f5f7")
    draw.text((42,77),"Native GASP",font=font(24,True),fill=COLORS[NATIVE])
    draw.text((222,77),"DCL",font=font(24,True),fill=COLORS[DCL])
    draw.text((310,77),"Common root and floor   /   orthographic, 0.25 m grid   /   pose samples at 60 Hz",font=font(24),fill="#c9d3dd")
    for col, frame in enumerate(meta["frames"]):
        frames = {rig: meta["rigs"][rig][take][col] for rig in (NATIVE,DCL)}
        verts = {rig: list(triples(binary(row["key"],"f"))) for rig,row in frames.items()}
        assert frames[NATIVE]["root"] == frames[DCL]["root"]
        left = LEFT + col*COLUMN
        draw.text((left+50,114),f"Frame {frame}    +{(frame-52)/60:.3f} s",font=font(22,True),fill="#eaf3f8")
        for view,(title,horizontal,vertical) in enumerate((("Front",0,1),("Side",2,1),("Top",0,2))):
            top = HEADER + ROW*view
            cell = Image.new("RGB",(COLUMN-5,ROW-6), "#1b2630")
            painter = ImageDraw.Draw(cell)
            cx=cell.width/2
            cy=cell.height-36 if view!=2 else cell.height/2
            def project(pt):
                screen_up = -pt[vertical] if view == 2 else pt[vertical]
                return (round(cx+pt[horizontal]*PPM),round(cy-screen_up*PPM))
            for i in range(-10,11):
                x,y = cx+i*PPM/4,cy-i*PPM/4
                color="#4d646b" if i==0 else "#2b3b46"
                painter.line([(x,0),(x,cell.height)], fill=color,width=2 if i==0 else 1)
                painter.line([(0,y),(cell.width,y)], fill=color,width=2 if i==0 else 1)
            masks={}
            for rig,pts in verts.items():
                screen=[project(pt) for pt in pts]
                mask=Image.new("L",cell.size)
                mp=ImageDraw.Draw(mask)
                for a,b,c in indices[rig]:
                    mp.polygon([screen[a],screen[b],screen[c]],fill=255)
                masks[rig]=mask
            overlap=ImageChops.multiply(masks[NATIVE],masks[DCL])
            cell.paste("#245650",mask=masks[NATIVE])
            cell.paste("#684032",mask=masks[DCL])
            cell.paste("#565c5c",mask=overlap)
            for rig,row in frames.items():
                points={k:project(v) for k,v in row["points"].items()}
                for chain in chains:
                    painter.line([points[j] for j in chain],fill=COLORS[rig],width=3 if rig==NATIVE else 2)
                for x,y in points.values():
                    painter.ellipse((x-3,y-3,x+3,y+3),outline=COLORS[rig],width=2)
            image.paste(cell,(left,top))
            if col==0:
                draw.text((15,top+18), title,font=font(20,True),fill="#d2dde4")
                draw.text((15,top+46), ["X / Y","Z / Y","X / −Z"][view],font=font(17),fill="#a9b5bf")
    draw.text((40,H-46),"Cameras follow the shared root in X/Z. Native yaw and vertical displacement are preserved. Gray marks overlapping mesh silhouettes.",font=font(21),fill="#c9d3dd")
    path=DATA/(take+".png")
    image.save(path)
    print(path)
