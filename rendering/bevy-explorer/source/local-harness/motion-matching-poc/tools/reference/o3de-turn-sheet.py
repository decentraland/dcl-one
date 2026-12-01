"""Crop a contact sheet from the native 1920x1080 GraphInput GPU capture."""

import argparse
import csv
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--manifest", type=Path, default=Path(__file__).resolve().parents[2] / ".local/o3de-port-data/manifest.json")
    args = parser.parse_args()
    with args.trace.open(newline="") as file:
        rows = {int(row["tick"]): row for row in csv.DictReader(file)}
    names = [motion["id"] for motion in json.loads(args.manifest.read_text())["motions"]]
    ticks = [82, 88, 90, 94, 100, 106, 112, 118, 124, 130, 140, 154]
    tile = (220, 240)
    sheet = Image.new("RGB", (tile[0] * 4, (tile[1] + 27) * 3), "#151619")
    pen = ImageDraw.Draw(sheet)
    font = ImageFont.load_default(size=15)
    for index, tick in enumerate(ticks):
        path = Path(f"{args.trace}.tick{tick:03}.png")
        with Image.open(path) as source:
            if source.size != (1920, 1080):
                raise ValueError(f"Unexpected native camera resolution {source.size} in {path}")
            crop = source.crop((766, 0, 1206, 480)).resize(tile, Image.Resampling.LANCZOS)
        x = (index % 4) * tile[0]
        y = (index // 4) * (tile[1] + 27)
        sheet.paste(crop, (x, y))
        seconds = (tick - 90) / 60
        name = names[int(rows[tick]["clip"])]
        pen.text((x + 7, y + tile[1] + 4), f"{tick}   {seconds:+.2f} s   {name}", fill="white", font=font)
    sheet.save(args.output)


if __name__ == "__main__":
    main()
