import argparse
import hashlib
import os
import struct
import zlib
from pathlib import Path
from dotenv import load_dotenv

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

DEFAULT_LETTER_SECRET = "FOR_MY_SPECIAL_PERSON_ONLY_2026"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    body = chunk_type + data
    crc = zlib.crc32(body) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + body + struct.pack(">I", crc)


def _iter_png_chunks(png_bytes: bytes):
    if not png_bytes.startswith(PNG_SIGNATURE):
        raise ValueError("Input bytes do not start with a valid PNG signature.")

    pos = len(PNG_SIGNATURE)
    total_len = len(png_bytes)

    while pos + 12 <= total_len:
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        chunk_type = png_bytes[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + length
        crc_end = data_end + 4

        if crc_end > total_len:
            raise ValueError(f"Truncated PNG chunk {chunk_type!r}.")

        data = png_bytes[data_start:data_end]
        yield chunk_type, data
        pos = crc_end

        if chunk_type == b"IEND":
            break


def _make_chamber_key_chunk(secret: str) -> bytes:
    keyword = b"ChamberKey"
    payload = keyword + b"\x00" + secret.encode("utf-8")
    return _png_chunk(b"tEXt", payload)


def inject_chamber_key_into_png(png_bytes: bytes, secret: str) -> bytes:
    """Insert or replace the ChamberKey tEXt chunk inside an existing PNG."""
    chunks = list(_iter_png_chunks(png_bytes))
    if not chunks or chunks[0][0] != b"IHDR":
        raise ValueError("PNG is missing a valid IHDR header chunk.")

    chamber_chunk = _make_chamber_key_chunk(secret)
    out = bytearray(PNG_SIGNATURE)
    inserted = False

    for chunk_type, data in chunks:
        # Remove any prior ChamberKey chunk so we don't duplicate it
        if chunk_type == b"tEXt" and data.startswith(b"ChamberKey\x00"):
            continue

        # Place tEXt right after IHDR (or right before IEND if needed)
        if chunk_type == b"IEND" and not inserted:
            out.extend(chamber_chunk)
            inserted = True

        out.extend(_png_chunk(chunk_type, data))

        if chunk_type == b"IHDR" and not inserted:
            out.extend(chamber_chunk)
            inserted = True

    return bytes(out)


def image_file_to_sealed_png(input_path: Path, secret: str) -> bytes:
    """Load an existing letter image (PNG, JPEG, etc.) and embed ChamberKey."""
    raw_bytes = input_path.read_bytes()

    if raw_bytes.startswith(PNG_SIGNATURE):
        return inject_chamber_key_into_png(raw_bytes, secret)

    if Image is None:
        raise RuntimeError(
            "Input is not a PNG, and Pillow is not installed to convert it. "
            "Install Pillow (`pip install pillow`) or pass a .png file."
        )

    with Image.open(input_path) as img:
        rgb_img = img.convert("RGB")
        width, height = rgb_img.size
        raw_pixels = rgb_img.tobytes()

    # Pack scanlines with filter type 0
    stride = width * 3
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        start = y * stride
        rows.extend(raw_pixels[start : start + stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=6)
    chamber_chunk = _make_chamber_key_chunk(secret)

    return (
        PNG_SIGNATURE
        + _png_chunk(b"IHDR", ihdr)
        + chamber_chunk
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def extract_chamber_key(png_bytes: bytes) -> str | None:
    """Read ChamberKey from a sealed PNG's tEXt chunks."""
    for chunk_type, data in _iter_png_chunks(png_bytes):
        if chunk_type == b"tEXt" and data.startswith(b"ChamberKey\x00"):
            _, value = data.split(b"\x00", 1)
            return value.decode("utf-8", errors="replace")
    return None


def main():
    load_dotenv(override=True)
    parser = argparse.ArgumentParser(
        description="Embed ChamberKey metadata into an existing letter image."
    )
    parser.add_argument(
        "-i", "--input",
        required=True,
        help="Path to your existing letter image (e.g., my_letter.png or my_letter.jpg)",
    )
    parser.add_argument(
        "-o", "--output",
        default="sealed_letter.png",
        help="Output sealed PNG path (default: sealed_letter.png)",
    )
    parser.add_argument(
        "--secret",
        default=os.getenv("CHAMBER_LETTER_SECRET", DEFAULT_LETTER_SECRET),
        help="Secret value to embed in ChamberKey (defaults to CHAMBER_LETTER_SECRET or built-in secret)",
    )
    args = parser.parse_args()

    in_path = Path(args.input)
    if not in_path.is_file():
        raise FileNotFoundError(f"Input letter image not found: {in_path}")

    png_bytes = image_file_to_sealed_png(in_path, args.secret)
    out_path = Path(args.output)
    out_path.write_bytes(png_bytes)

    decoded = extract_chamber_key(png_bytes)
    sha256_hex = hashlib.sha256(png_bytes).hexdigest()

    print(f"Source letter: {in_path.resolve()}")
    print(f"Sealed output: {out_path.resolve()}")
    print("Embedded PNG chunk: ChamberKey")
    print(f"Verified decode match: {decoded == args.secret}")
    print(f"SHA-256: {sha256_hex}")


if __name__ == "__main__":
    main()