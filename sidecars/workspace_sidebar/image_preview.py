#!/usr/bin/env python3
"""图片元数据读取与多格式 PNG 转码脚本，供 Better Sidebar 预览 TIFF/HEIC/PSD/RAW 等格式使用。"""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from typing import Any

# 允许高分辨率科研大图（3 亿像素），避免 Pillow DecompressionBomb 误报
MAX_PIXELS = 300_000_000

MODE_BIT_DEPTH = {
    "1": 1,
    "L": 8,
    "P": 8,
    "RGB": 8,
    "RGBA": 8,
    "CMYK": 8,
    "YCbCr": 8,
    "LAB": 8,
    "HSV": 8,
    "LA": 8,
    "PA": 8,
    "RGBa": 8,
    "RGBX": 8,
    "I": 32,
    "I;16": 16,
    "I;16L": 16,
    "I;16B": 16,
    "I;16N": 16,
    "I;16S": 16,
    "F": 32,
}


def clamp_max_dim(raw_val: str | None) -> int:
    """将最大边长参数钳位在 [256, 4096] 区间；传 0 表示保持原尺寸，默认 2400。"""
    if raw_val is None or str(raw_val).strip() == "":
        return 2400
    try:
        val = int(float(raw_val))
    except ValueError:
        return 2400
    if val == 0:
        return 0
    return max(256, min(4096, val))


def parse_frame_num(raw_frame: str | None) -> int:
    """解析 1-based 帧号/页码参数，默认 1。"""
    if raw_frame is None or str(raw_frame).strip() == "":
        return 1
    frame = int(raw_frame)
    if frame < 1:
        raise ValueError("帧号必须大于等于 1")
    return frame


def _extract_dpi(info_dict: dict[str, Any]) -> list[float] | None:
    dpi = info_dict.get("dpi")
    if isinstance(dpi, (tuple, list)) and len(dpi) >= 2:
        try:
            x = round(float(dpi[0]), 2)
            y = round(float(dpi[1]), 2)
            if x > 0 and y > 0:
                return [x, y]
        except (TypeError, ValueError):
            pass
    return None


def _normalize_hdr_array(arr: Any, is_float: bool, is_signed: bool = False) -> tuple[Any, bool]:
    """将高动态范围或浮点二维/多维数组归一化为 uint8，并返回 (uint8_arr, tone_mapped)。"""
    import numpy as np

    work = np.asarray(arr, dtype=np.float64)
    finite_mask = np.isfinite(work)
    if not np.any(finite_mask):
        return np.zeros(work.shape, dtype=np.uint8), True

    finite_vals = work[finite_mask]
    vmin = float(np.min(finite_vals))
    vmax = float(np.max(finite_vals))

    if not np.all(finite_mask):
        work = np.where(finite_mask, work, vmin)

    if not is_float and not is_signed and 0.0 <= vmin and vmax <= 255.0:
        return np.clip(work, 0, 255).astype(np.uint8), False

    # 16-bit 无符号且动态范围足够宽的常规图像直接按满量程缩放以保留自然曝光
    if not is_float and not is_signed and 0.0 <= vmin and 4095.0 < vmax <= 65535.0 and (vmax - vmin) > 8192.0:
        scaled = np.clip(work / 65535.0 * 255.0, 0, 255).astype(np.uint8)
        return scaled, False

    if vmax <= vmin:
        return np.zeros(work.shape, dtype=np.uint8), True

    # 浮点图、10/12-bit 科学相机图或窄动态范围图采用 0.1%-99.9% 分位数线性拉伸
    p_low = float(np.percentile(finite_vals, 0.1))
    p_high = float(np.percentile(finite_vals, 99.9))
    if p_high <= p_low:
        p_low, p_high = vmin, vmax

    if p_high <= p_low:
        return np.zeros(work.shape, dtype=np.uint8), True

    norm = (work - p_low) / (p_high - p_low)
    out = np.clip(norm * 255.0, 0, 255).astype(np.uint8)
    return out, True


def _pil_convert_hdr_gray(img: Any) -> tuple[Any, bool]:
    """将 Pillow 的 I;16* / I / F 高位深灰度模式转为 L 模式。"""
    from PIL import Image

    mode = img.mode
    is_float = mode == "F"
    is_signed = mode in ("I", "I;16S")

    try:
        import numpy as np

        arr = np.array(img)
        uint8_arr, tone_mapped = _normalize_hdr_array(arr, is_float=is_float, is_signed=is_signed)
        return Image.fromarray(uint8_arr, mode="L"), tone_mapped
    except ImportError:
        extrema = img.getextrema()
        if not isinstance(extrema, tuple) or len(extrema) != 2:
            return img.convert("L"), True
        vmin, vmax = float(extrema[0]), float(extrema[1])
        if not is_float and not is_signed and 0.0 <= vmin and vmax <= 255.0:
            return img.point(lambda p: int(max(0, min(255, p)))).convert("L"), False
        if not is_float and not is_signed and 0.0 <= vmin and 4095.0 < vmax <= 65535.0 and (vmax - vmin) > 8192.0:
            return img.point(lambda p: int(max(0, min(255, p * 255.0 / 65535.0)))).convert("L"), False
        if vmax <= vmin:
            return Image.new("L", img.size, 0), True
        scale = 255.0 / (vmax - vmin)
        return img.point(lambda p: int(max(0, min(255, (p - vmin) * scale)))).convert("L"), True


def _pil_to_display_image(img: Any) -> tuple[Any, bool]:
    """将任意 Pillow Image 帧规范化为适合 PNG 展示的 RGB 或 RGBA，并返回 tone_mapped 标志。"""
    from PIL import Image, ImageCms, ImageOps

    tone_mapped = False
    mode = img.mode

    if mode in ("I;16", "I;16L", "I;16B", "I;16N", "I;16S", "I", "F"):
        img, tone_mapped = _pil_convert_hdr_gray(img)
        mode = img.mode

    if mode == "CMYK":
        icc = img.info.get("icc_profile")
        converted = None
        if icc:
            try:
                src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc))
                dst_profile = ImageCms.createProfile("sRGB")
                converted = ImageCms.profileToProfile(img, src_profile, dst_profile, outputMode="RGB")
            except Exception:
                converted = None
        img = converted if converted is not None else img.convert("RGB")
        mode = img.mode

    # 修正 EXIF 方向（在色彩转换之后避免部分模式下 transpose 受限）
    try:
        img = ImageOps.exif_transpose(img)
    except Exception:
        pass

    has_alpha = mode in ("RGBA", "LA", "PA", "RGBa") or (mode == "P" and "transparency" in img.info)
    target_mode = "RGBA" if has_alpha else "RGB"
    if img.mode != target_mode:
        img = img.convert(target_mode)

    return img, tone_mapped


def _encode_pil_png(img: Any, max_dim: int) -> bytes:
    """按 max_dim 等比缩放 Pillow 图像并编码为 PNG 字节流。"""
    from PIL import Image

    if max_dim > 0:
        w, h = img.size
        longest = max(w, h)
        if longest > max_dim:
            scale = max_dim / float(longest)
            new_w = max(1, int(round(w * scale)))
            new_h = max(1, int(round(h * scale)))
            img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def _probe_pillow(image_path: str) -> dict:
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(image_path) as img:
        mode = img.mode
        n_frames = int(getattr(img, "n_frames", 1) or 1)
        w, h = img.size
        fmt = img.format or os.path.splitext(image_path)[1].lstrip(".").upper()
        bit_depth = MODE_BIT_DEPTH.get(mode, 8)
        dpi = _extract_dpi(img.info or {})
        _, tone_mapped = _pil_to_display_image(img)
        return {
            "width": int(w),
            "height": int(h),
            "mode": mode,
            "format": fmt,
            "frameCount": n_frames,
            "bitDepth": bit_depth,
            "toneMapped": tone_mapped,
            "dpi": dpi,
            "engine": "pillow",
        }


def _render_pillow(image_path: str, frame: int, max_dim: int) -> bytes:
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(image_path) as img:
        n_frames = int(getattr(img, "n_frames", 1) or 1)
        if frame > n_frames:
            raise ValueError(f"页码/帧号超出范围（共 {n_frames} 帧，请求第 {frame} 帧）")
        if frame > 1:
            img.seek(frame - 1)
        disp_img, _ = _pil_to_display_image(img)
        return _encode_pil_png(disp_img, max_dim)


def _is_tiff_path(image_path: str) -> bool:
    return os.path.splitext(image_path)[1].lower() in (".tif", ".tiff")


def _tifffile_select_frame(tif: Any, frame: int) -> tuple[Any, int, tuple[int, int, str, int]]:
    """从 tifffile 读取指定帧及基础信息。"""
    pages = tif.pages
    n_frames = len(pages)
    if frame > n_frames:
        raise ValueError(f"页码/帧号超出范围（共 {n_frames} 帧，请求第 {frame} 帧）")
    page = pages[frame - 1]
    arr = page.asarray()
    # 处理常见多通道维度顺序 (C, H, W) -> (H, W, C)
    if arr.ndim == 3 and arr.shape[0] in (1, 3, 4) and arr.shape[2] not in (1, 3, 4):
        arr = arr.transpose(1, 2, 0)
    if arr.ndim == 3 and arr.shape[2] == 1:
        arr = arr[:, :, 0]
    h, w = int(arr.shape[0]), int(arr.shape[1])
    dtype_str = str(arr.dtype)
    bit_depth = int(arr.dtype.itemsize * 8)
    channels = 1 if arr.ndim == 2 else int(arr.shape[2])
    mode_desc = f"{channels}ch-{dtype_str}"
    return arr, n_frames, (w, h, mode_desc, bit_depth)


def _probe_tifffile(image_path: str) -> dict:
    import numpy as np
    import tifffile

    with tifffile.TiffFile(image_path) as tif:
        arr, n_frames, (w, h, mode_desc, bit_depth) = _tifffile_select_frame(tif, 1)
        is_float = np.issubdtype(arr.dtype, np.floating)
        is_signed = np.issubdtype(arr.dtype, np.signedinteger)
        _, tone_mapped = _normalize_hdr_array(arr, is_float=is_float, is_signed=is_signed)
        return {
            "width": w,
            "height": h,
            "mode": mode_desc,
            "format": "TIFF",
            "frameCount": n_frames,
            "bitDepth": bit_depth,
            "toneMapped": tone_mapped,
            "dpi": None,
            "engine": "tifffile",
        }


def _render_tifffile(image_path: str, frame: int, max_dim: int) -> bytes:
    import numpy as np
    import tifffile
    from PIL import Image

    with tifffile.TiffFile(image_path) as tif:
        arr, _, _ = _tifffile_select_frame(tif, frame)
        is_float = np.issubdtype(arr.dtype, np.floating)
        is_signed = np.issubdtype(arr.dtype, np.signedinteger)
        uint8_arr, _ = _normalize_hdr_array(arr, is_float=is_float, is_signed=is_signed)
        if uint8_arr.ndim == 2:
            img = Image.fromarray(uint8_arr, mode="L").convert("RGB")
        elif uint8_arr.ndim == 3 and uint8_arr.shape[2] == 4:
            img = Image.fromarray(uint8_arr, mode="RGBA")
        elif uint8_arr.ndim == 3 and uint8_arr.shape[2] >= 3:
            img = Image.fromarray(uint8_arr[:, :, :3], mode="RGB")
        else:
            img = Image.fromarray(uint8_arr[:, :, 0], mode="L").convert("RGB")
        return _encode_pil_png(img, max_dim)


def _sips_bin() -> str | None:
    return shutil.which("sips") or ("/usr/bin/sips" if os.path.isfile("/usr/bin/sips") else None)


def _probe_sips(image_path: str) -> dict:
    sips = _sips_bin()
    if not sips:
        raise RuntimeError("系统未找到 sips 命令")
    proc = subprocess.run(
        [sips, "-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", "-g", "bitsPerSample", image_path],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or proc.stdout.strip() or "sips 读取失败")

    props: dict[str, str] = {}
    for line in proc.stdout.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            props[k.strip()] = v.strip()

    width = int(float(props.get("pixelWidth", "0") or 0))
    height = int(float(props.get("pixelHeight", "0") or 0))
    if width <= 0 or height <= 0:
        raise RuntimeError("sips 未读取到有效图像尺寸")

    bits = 8
    try:
        bits = int(float(props.get("bitsPerSample", "8") or 8))
    except ValueError:
        bits = 8

    fmt = (props.get("format") or os.path.splitext(image_path)[1].lstrip(".")).upper()
    return {
        "width": width,
        "height": height,
        "mode": fmt,
        "format": fmt,
        "frameCount": 1,
        "bitDepth": bits,
        "toneMapped": False,
        "dpi": None,
        "engine": "sips",
    }


def _render_sips(image_path: str, frame: int, max_dim: int) -> bytes:
    if frame > 1:
        raise ValueError(f"当前解码引擎不支持第 {frame} 帧（仅支持第 1 帧）")
    sips = _sips_bin()
    if not sips:
        raise RuntimeError("系统未找到 sips 命令")

    with tempfile.TemporaryDirectory() as tmpdir:
        out_png = os.path.join(tmpdir, "out.png")
        cmd = [sips, "-s", "format", "png"]
        if max_dim > 0:
            # 仅在图片超出 max_dim 时缩放，避免放大低分辨率图片
            try:
                info = _probe_sips(image_path)
                if max(info["width"], info["height"]) > max_dim:
                    cmd.extend(["-Z", str(max_dim)])
            except Exception:
                cmd.extend(["-Z", str(max_dim)])
        cmd.extend([image_path, "--out", out_png])

        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0 or not os.path.isfile(out_png):
            raise RuntimeError(proc.stderr.strip() or proc.stdout.strip() or "sips 转码 PNG 失败")
        with open(out_png, "rb") as f:
            return f.read()


def cmd_info(image_path: str) -> dict:
    errors = []
    try:
        return _probe_pillow(image_path)
    except Exception as exc:
        errors.append(f"Pillow: {exc}")

    if _is_tiff_path(image_path):
        try:
            return _probe_tifffile(image_path)
        except ImportError:
            pass
        except Exception as exc:
            errors.append(f"tifffile: {exc}")

    try:
        return _probe_sips(image_path)
    except Exception as exc:
        errors.append(f"sips: {exc}")

    return {"error": f"读取图片信息失败（{'; '.join(errors)}）"}


def cmd_render(image_path: str, frame: int, max_dim: int) -> bytes:
    errors = []
    try:
        return _render_pillow(image_path, frame, max_dim)
    except ValueError as exc:
        # 页码越界直接报错，不回退给仅支持单帧的 sips
        if "超出范围" in str(exc):
            raise
        errors.append(f"Pillow: {exc}")
    except Exception as exc:
        errors.append(f"Pillow: {exc}")

    if _is_tiff_path(image_path):
        try:
            return _render_tifffile(image_path, frame, max_dim)
        except ImportError:
            pass
        except ValueError as exc:
            if "超出范围" in str(exc):
                raise
            errors.append(f"tifffile: {exc}")
        except Exception as exc:
            errors.append(f"tifffile: {exc}")

    try:
        return _render_sips(image_path, frame, max_dim)
    except Exception as exc:
        errors.append(f"sips: {exc}")

    raise RuntimeError(f"图片转码失败（{'; '.join(errors)}）")


def main() -> None:
    if len(sys.argv) < 3:
        print(json.dumps({"error": "用法: image_preview.py <info|render> <image_path> [frame] [max_dim]"}, ensure_ascii=False))
        sys.exit(1)

    action = sys.argv[1].strip().lower()
    image_path = sys.argv[2]

    if not os.path.isfile(image_path):
        msg = "图片文件不存在"
        if action == "render":
            sys.stderr.write(msg + "\n")
        else:
            print(json.dumps({"error": msg}, ensure_ascii=False))
        sys.exit(1)

    if action == "info":
        try:
            result = cmd_info(image_path)
            print(json.dumps(result, ensure_ascii=False))
            if "error" in result:
                sys.exit(1)
        except Exception as exc:
            print(json.dumps({"error": f"读取图片信息失败: {exc}"}, ensure_ascii=False))
            sys.exit(1)
        return

    if action == "render":
        try:
            frame = parse_frame_num(sys.argv[3] if len(sys.argv) > 3 else None)
            max_dim = clamp_max_dim(sys.argv[4] if len(sys.argv) > 4 else None)
            png_bytes = cmd_render(image_path, frame, max_dim)
            sys.stdout.buffer.write(png_bytes)
            sys.stdout.buffer.flush()
        except Exception as exc:
            sys.stderr.write(f"图片转码失败: {exc}\n")
            sys.exit(1)
        return

    print(json.dumps({"error": f"未知图片子命令: {action}"}, ensure_ascii=False))
    sys.exit(1)


if __name__ == "__main__":
    main()
