#!/usr/bin/env python3
"""
Extract translations from a Ren'Py native DLL translation wrapper into a pure-Python,
WebAssembly-compatible overlay (game/mist_zh_dict.json + game/00_mist_zh_translate.rpy).

Usage:
  python scripts/extract-renpy-dll-tl.py --game <renpy_game_dir> --out <overlay_dir>
"""
import argparse
import ast
import base64
import ctypes
import json
import os
import re
import shutil
import tempfile
import zlib


def decode_hook_code(game_root):
    game_dir = os.path.join(game_root, "game")
    for fname in sorted(os.listdir(game_dir)):
        if not fname.endswith(".rpy"):
            continue
        full = os.path.join(game_dir, fname)
        try:
            txt = open(full, "r", encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        m = re.search(r"b64decode\(\s*['\"]([A-Za-z0-9+/=]{200,})['\"]\s*\)", txt)
        if not m:
            continue
        raw = base64.b64decode(m.group(1)).decode("utf-8")
        km = re.search(r"\^\s*(\d+)", raw)
        fm = re.search(r"def\s+(\w+)\s*\(", raw)
        if km and fm:
            key = int(km.group(1))
            fn = fm.group(1)

            def repl(mo):
                nums = [int(x.strip()) for x in mo.group(1).split(",") if x.strip()]
                return repr("".join(chr(c ^ key) for c in nums))

            raw = re.sub(rf"{fn}\(\[([0-9,\s]+)\]\)", repl, raw)
        return fname, raw
    raise RuntimeError("No obfuscated DLL hook found in game/*.rpy")


def build_dll_lookup(game_root, decoded_code):
    """Execute the decoded loader's ctypes setup against a local copy of translation.dll
    (without executing the decrypted ad/popup payload!) and return the lookup(text, exact) callable.
    """
    dll_src = os.path.join(game_root, "game", "cache", "windows", "x86_64", "translation.dll")
    if not os.path.isfile(dll_src):
        raise FileNotFoundError(f"Missing {dll_src}")

    tmp_dir = tempfile.mkdtemp(prefix="mist-renpy-dll-")
    local_dll = os.path.join(tmp_dir, "translation.dll")
    shutil.copy2(dll_src, local_dll)

    # Find lookup def name and cut right after its function body ends (before decrypting/exec'ing the ad payload)
    lookup_name = None
    lookup_line = -1
    lines = decoded_code.splitlines()
    for i, line in enumerate(lines):
        dm = re.match(r"^\s+def\s+(_\w+)\s*\(\s*_\w+\s*,\s*_\w+\s*=\s*0\s*\)\s*:", line)
        if dm:
            lookup_name = dm.group(1)
            lookup_line = i
            break
    if not lookup_name:
        raise RuntimeError("Could not locate lookup function definition in decoded hook")

    def_indent = len(lines[lookup_line]) - len(lines[lookup_line].lstrip())
    cut_idx = lookup_line + 1
    while cut_idx < len(lines):
        s = lines[cut_idx]
        if s.strip() and (len(s) - len(s.lstrip())) <= def_indent:
            break
        cut_idx += 1

    snippet_lines = lines[:cut_idx]
    snippet = "\n".join(snippet_lines) + f"\n    __MIST_LOOKUP__ = {lookup_name}\nexcept Exception as __e:\n    raise\n"

    class DummyLoader:
        def load(self, rel):
            return open(os.path.join(game_root, "game", rel), "rb")

    class DummyRenpy:
        android = False
        loader = DummyLoader()
        def notify(self, msg):
            pass

    class DummyConfig:
        gamedir = os.path.join(game_root, "game")

    # Patch os.path.abspath/join so cache/windows/x86_64/translation.dll resolves to local_dll
    orig_abspath = os.path.abspath
    def patched_abspath(p):
        if p.replace("\\", "/").lower().endswith("cache/windows/x86_64/translation.dll"):
            return local_dll
        return orig_abspath(p)

    os.path.abspath = patched_abspath
    ns = {"renpy": DummyRenpy(), "config": DummyConfig(), "__builtins__": __builtins__}
    try:
        exec(compile(snippet, "<mist-dll-extract>", "exec"), ns, ns)
    finally:
        os.path.abspath = orig_abspath

    lookup = ns.get("__MIST_LOOKUP__")
    if not callable(lookup):
        raise RuntimeError("Failed to initialize DLL lookup function")
    return lookup, tmp_dir


def split_say_markup(text):
    parts, start, i, n = [], 0, 0, len(text)
    while i < n:
        c = text[i]
        if c == "[":
            depth, j = 0, i + 1
            while j < n:
                if text[j] == "[":
                    depth += 1
                elif text[j] == "]":
                    if depth == 0:
                        break
                    depth -= 1
                j += 1
        elif c == "{":
            j = text.find("}", i)
        else:
            i += 1
            continue
        if j < 0 or j >= n:
            break
        parts.append(text[start:i])
        parts.append(text[i:j + 1])
        i = start = j + 1
    parts.append(text[start:])
    return parts


def normalize_key(text):
    text = re.sub(r"(?<!\s)  (?!\s)", " ", text).strip()
    return text.replace("\u2019", "'")


def extract_strings_from_rpy(text):
    out = set()
    # Match Python/Ren'Py quoted string literals (double or single quoted, handling escapes)
    for m in re.finditer(r'"((?:\\.|[^"\\\r\n])*)"|\'((?:\\.|[^\'\\\r\n])*)\'', text):
        raw = m.group(1) if m.group(1) is not None else m.group(2)
        if not raw or len(raw) > 2000:
            continue
        try:
            val = bytes(raw, "utf-8").decode("unicode_escape")
            # Preserve non-ASCII UTF-8 if unicode_escape mangled bytes
            if any(ord(c) > 127 for c in raw):
                val = raw.replace('\\"', '"').replace("\\'", "'").replace("\\n", "\n").replace("\\\\", "\\")
        except Exception:
            val = raw.replace('\\"', '"').replace("\\'", "'").replace("\\n", "\n")
        if val.strip():
            out.add(val)
    return out


def extract_strings_from_rpyc(file_path):
    out = set()
    try:
        buf = open(file_path, "rb").read()
    except OSError:
        return out
    if not buf.startswith(b"RENPY RPC2"):
        return out
    pos = 10
    while pos + 12 <= len(buf):
        slot = int.from_bytes(buf[pos:pos + 4], "little")
        start = int.from_bytes(buf[pos + 4:pos + 8], "little")
        length = int.from_bytes(buf[pos + 8:pos + 12], "little")
        pos += 12
        if slot == 0:
            break
        try:
            dec = zlib.decompress(buf[start:start + length])
        except Exception:
            continue
        # Extract printable UTF-8 runs from pickle string payloads (protocol 2/4 BINUNICODE/SHORT_BINUNICODE)
        i, n = 0, len(dec)
        while i < n:
            op = dec[i]
            if op == 0x8C and i + 2 <= n:  # SHORT_BINUNICODE
                ln = dec[i + 1]
                if 1 <= ln <= 2000 and i + 2 + ln <= n:
                    try:
                        s = dec[i + 2:i + 2 + ln].decode("utf-8")
                        if s.strip() and any(ch.isalpha() for ch in s):
                            out.add(s)
                    except UnicodeDecodeError:
                        pass
                i += 2 + ln
            elif op == 0x58 and i + 5 <= n:  # BINUNICODE
                ln = int.from_bytes(dec[i + 1:i + 5], "little")
                if 1 <= ln <= 4000 and i + 5 + ln <= n:
                    try:
                        s = dec[i + 5:i + 5 + ln].decode("utf-8")
                        if s.strip() and any(ch.isalpha() for ch in s):
                            out.add(s)
                    except UnicodeDecodeError:
                        pass
                i += 5 + ln
            else:
                i += 1
    return out


def collect_candidates(game_root):
    raw_strings = set()
    for sub in ("game", os.path.join("renpy", "common")):
        base = os.path.join(game_root, sub)
        if not os.path.isdir(base):
            continue
        for dp, dns, fns in os.walk(base):
            dns[:] = [d for d in dns if d not in ("images", "audio", "videos", "saves", "cache", "__pycache__")]
            for fn in fns:
                fp = os.path.join(dp, fn)
                if fn.endswith((".rpy", ".rpym")):
                    try:
                        raw_strings.update(extract_strings_from_rpy(open(fp, "r", encoding="utf-8", errors="ignore").read()))
                    except OSError:
                        pass
                elif fn.endswith((".rpyc", ".rpymc")):
                    raw_strings.update(extract_strings_from_rpyc(fp))

    # Add common Ren'Py UI strings explicitly
    raw_strings.update([
        "Start", "Load", "Save", "Preferences", "About", "Help", "Quit", "Return", "Main Menu",
        "History", "Skip", "Auto", "Q.Save", "Q.Load", "Back", "Yes", "No", "Cancel", "Confirm",
        "Auto-Forward Time", "Text Speed", "Music Volume", "Sound Volume", "Voice Volume",
        "Display", "Window", "Fullscreen", "Rollback Side", "Left", "Right", "Disable", "Enable",
        "Unseen Text", "After Choices", "Transitions", "All", "Mute All", "Test", "Empty Slot",
        "Are you sure?", "Are you sure you want to quit?", "Are you sure you want to return to the main menu?\nThis will lose unsaved progress.",
        "Are you sure you want to load this save?", "Are you sure you want to overwrite your save?",
        "Are you sure you want to delete this save?", "Quick Saves", "Auto Saves", "Page {}",
        "The dialogue history is empty.", "Gallery", "Replay", "Extras", "Bonus", "Continue",
    ])

    # Expand into normalized full strings + markup-split pieces + newline-split lines
    candidates = set()
    for s in raw_strings:
        if not s or len(s) > 2000:
            continue
        # Skip obvious file paths / URLs / hex colors
        if re.match(r"^(?:#[0-9a-fA-F]{3,8}|https?://|[\w./\\-]+\.(?:png|jpg|jpeg|webp|ogg|mp3|wav|webm|mp4|ttf|otf|rpy|rpyc))$", s.strip()):
            continue
        norm = normalize_key(s)
        if norm:
            candidates.add(norm)
        parts = split_say_markup(s)
        for idx in range(0, len(parts), 2):
            p = parts[idx]
            if not p.strip():
                continue
            for line in p.split("\n"):
                nl = normalize_key(line)
                if nl:
                    candidates.add(nl)
    return candidates


PURE_PY_HOOK_RPY = r'''# mist: Pure-Python Chinese translation overlay (WebAssembly-compatible, zero DLL/ad/network)
init -900 python:
    import json as _mist_json
    import re as _mist_re
    import renpy as _mist_renpy

    _MIST_EXACT = {}
    _MIST_EXACT_LOWER = {}
    _MIST_FUZZY = {}
    _MIST_FUZZY_LOWER = {}

    try:
        with _mist_renpy.loader.load("mist_zh_dict.json") as _mf:
            _md = _mist_json.loads(_mf.read().decode("utf-8"))
        _MIST_EXACT = _md.get("exact") or {}
        _MIST_FUZZY = _md.get("fuzzy") or {}
        _MIST_EXACT_LOWER = {k.lower(): v for k, v in _MIST_EXACT.items()}
        _MIST_FUZZY_LOWER = {k.lower(): v for k, v in _MIST_FUZZY.items()}
    except Exception as _me:
        print("[mist-zh] Failed to load mist_zh_dict.json:", _me)

    def _mist_norm(text):
        text = _mist_re.sub(r'(?<!\s)  (?!\s)', ' ', text).strip()
        if "\u2019" in text:
            text = text.replace("\u2019", "'")
        return text

    def _mist_lookup(text, exact=0):
        if not text or not text.strip():
            return text, True
        norm = _mist_norm(text)
        res = _MIST_EXACT.get(norm)
        if res is None:
            res = _MIST_EXACT_LOWER.get(norm.lower())
        if res is None and not exact:
            res = _MIST_FUZZY.get(norm)
            if res is None:
                res = _MIST_FUZZY_LOWER.get(norm.lower())
        if res is None:
            return text, False
        return res, True

    def _mist_split_markup(text):
        parts, start, i, n = [], 0, 0, len(text)
        while i < n:
            c = text[i]
            if c == "[":
                depth, j = 0, i + 1
                while j < n:
                    if text[j] == "[":
                        depth += 1
                    elif text[j] == "]":
                        if depth == 0:
                            break
                        depth -= 1
                    j += 1
            elif c == "{":
                j = text.find("}", i)
            else:
                i += 1
                continue
            if j < 0 or j >= n:
                break
            parts.append(text[start:i])
            parts.append(text[i:j + 1])
            i = start = j + 1
        parts.append(text[start:])
        return parts

    def _mist_translate_say_piece(piece):
        if "\n" in piece:
            return "\n".join(_mist_translate_say_piece(line) for line in piece.split("\n"))
        core = piece.strip()
        if not core:
            return piece
        start = piece.index(core)
        translated, done = _mist_lookup(core, 1)
        if not done:
            return piece
        translated = translated.replace("[", "[[").replace("{", "{{")
        if getattr(config, "old_substitutions", True):
            translated = translated.replace("%", "%%")
        return piece[:start] + translated + piece[start + len(core):]

    _mist_orig_replace_text = None
    _mist_orig_say_filter = None

    def _mist_replace_text(text):
        res, done = _mist_lookup(text, 0)
        if _mist_orig_replace_text is None:
            return res
        if done:
            return _mist_orig_replace_text(res)
        return _mist_lookup(_mist_orig_replace_text(text), 0)[0]

    def _mist_say_filter(text):
        if text and "[[" not in text and "{{" not in text:
            parts = _mist_split_markup(text)
            for idx in range(0, len(parts), 2):
                parts[idx] = _mist_translate_say_piece(parts[idx])
            text = "".join(parts)
        if _mist_orig_say_filter is not None:
            return _mist_orig_say_filter(text)
        return text

    def _mist_install_zh_hooks():
        global _mist_orig_replace_text, _mist_orig_say_filter
        cur_r = getattr(config, "replace_text", None)
        if cur_r is not _mist_replace_text:
            _mist_orig_replace_text = cur_r
            config.replace_text = _mist_replace_text
        cur_f = getattr(config, "say_menu_text_filter", None)
        if cur_f is not _mist_say_filter:
            _mist_orig_say_filter = cur_f
            config.say_menu_text_filter = _mist_say_filter

    if _mist_install_zh_hooks not in config.start_callbacks:
        config.start_callbacks.append(_mist_install_zh_hooks)
    if _mist_install_zh_hooks not in config.after_load_callbacks:
        config.after_load_callbacks.append(_mist_install_zh_hooks)

init 999 python:
    _mist_install_zh_hooks()
'''


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--game", required=True, help="Path to Ren'Py game root (containing game/ and renpy/)")
    ap.add_argument("--out", required=True, help="Output overlay directory (writes <out>/game/...)")
    args = ap.parse_args()

    hook_file, decoded = decode_hook_code(args.game)
    lookup, tmp_dir = build_dll_lookup(args.game, decoded)
    try:
        candidates = collect_candidates(args.game)
        exact_map = {}
        fuzzy_map = {}
        for s in sorted(candidates):
            r_exact = lookup(s, 1)
            if r_exact and r_exact != s:
                exact_map[s] = r_exact
                continue
            r_fuzzy = lookup(s, 0)
            if r_fuzzy and r_fuzzy != s:
                fuzzy_map[s] = r_fuzzy

        out_game = os.path.join(args.out, "game")
        os.makedirs(out_game, exist_ok=True)
        dict_path = os.path.join(out_game, "mist_zh_dict.json")
        rpy_path = os.path.join(out_game, "00_mist_zh_translate.rpy")
        with open(dict_path, "w", encoding="utf-8") as f:
            json.dump({"exact": exact_map, "fuzzy": fuzzy_map}, f, ensure_ascii=False, separators=(",", ":"))
        with open(rpy_path, "w", encoding="utf-8") as f:
            f.write(PURE_PY_HOOK_RPY)

        print(json.dumps({
            "ok": True,
            "hookFile": hook_file,
            "candidates": len(candidates),
            "exactHits": len(exact_map),
            "fuzzyHits": len(fuzzy_map),
            "dictBytes": os.path.getsize(dict_path),
            "out": out_game,
        }, ensure_ascii=False))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
