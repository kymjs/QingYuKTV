#!/usr/bin/env python3
"""从原唱分离伴奏。优先 DirectML，失败再回退 CPU。"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model", default="UVR-MDX-NET-Inst_HQ_3.onnx")
    return parser.parse_args()


def run_separator(input_path: str, output_path: str, model: str, use_directml: bool) -> None:
    from audio_separator.separator import Separator

    work = tempfile.mkdtemp(prefix="ktv-sep-")
    try:
        separator = Separator(
            output_dir=work,
            output_format="FLAC",
            use_directml=use_directml,
        )
        separator.load_model(model_filename=model)
        outputs = separator.separate(input_path)
        picked = None
        for name in outputs or []:
            lower = str(name).lower()
            full = name if os.path.isabs(name) else os.path.join(work, name)
            if "instrument" in lower or "no_vocal" in lower or "accomp" in lower:
                picked = full
                break
        if not picked:
            for name in outputs or []:
                lower = str(name).lower()
                full = name if os.path.isabs(name) else os.path.join(work, name)
                if "vocal" not in lower:
                    picked = full
                    break
        if not picked or not os.path.exists(picked):
            raise RuntimeError("分离完成但没有找到伴奏文件")
        os.makedirs(os.path.dirname(output_path), exist_ok=True)
        shutil.copyfile(picked, output_path)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    args = parse_args()
    errors = []
    for use_directml in (True, False):
        try:
            run_separator(args.input, args.output, args.model, use_directml)
            print("OK", "directml" if use_directml else "cpu")
            return 0
        except Exception as exc:  # noqa: BLE001
            errors.append(("directml" if use_directml else "cpu") + ": " + str(exc))
    sys.stderr.write(" | ".join(errors) + "\n")
    return 1


if __name__ == "__main__":
    sys.exit(main())
