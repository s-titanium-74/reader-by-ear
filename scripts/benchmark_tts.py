#!/usr/bin/env python3
"""Generate the Phase 1 TTS listening samples and timing report."""

import argparse
import base64
import csv
import http.client
import json
import os
import random
import statistics
import sys
import time
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


ENDPOINT = "https://openrouter.ai/api/v1/audio/speech"
GOOGLE_ENDPOINT = "https://texttospeech.googleapis.com/v1/text:synthesize"
REPETITIONS = 3
MODELS = (
    ("hexgrad/kokoro-82m", "deepinfra/us", {"ja": "jf_alpha", "en": "af_alloy"}),
    ("qwen/qwen3-tts-1.7b", "together", {"ja": "ono_anna", "en": "ryan"}),
    ("elevenlabs/eleven-v4-turbo", "elevenlabs", {"ja": "george", "en": "george"}),
)
SPEECHIFY_MODEL = ("speechify/simba-3.5", "speechify", {"ja": "geffen_32", "en": "geffen_32"})
WAVENET_VOICES = {"ja": "ja-JP-Wavenet-C", "en": "en-US-Wavenet-D"}
SAMPLES = (
    ("ja", "ja", "森田あおいさんは、12月2日の午前9時15分に、京都駅から2.5キロ先の会場へ向かいました。資料のPDFは、当日の朝に配布されました。"),
    ("en", "en", "On December 2, Nora Patel walked 2.5 miles to the Bristol station. She arrived at 9:15 a.m. and sent the PDF from the platform."),
    ("ja-mixed", "ja", "山本れいさんは、12月2日にOpen Source Summitで発表しました。会場はCity Hallから1.5キロ先で、受付ではQRコードを読み取ります。"),
    ("en-mixed", "en", "On December 2, Maya Chen took the train to 新宿駅. The meeting was 1.5 km away at 東京市民会館, and the team shared an FAQ before the talk."),
)


def synthesize(key, payload):
    request = Request(
        ENDPOINT,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    started = time.perf_counter()
    with urlopen(request, timeout=60) as response:
        if response.headers.get_content_type() != "audio/mpeg":
            raise ValueError("response was not MP3")
        first_byte = response.read(1)
        first_byte_ms = (time.perf_counter() - started) * 1000
        audio = first_byte + response.read()
        total_ms = (time.perf_counter() - started) * 1000
        if not audio:
            raise ValueError("empty audio response")
        return audio, {
            "first_byte_ms": round(first_byte_ms, 1),
            "total_ms": round(total_ms, 1),
            "generation_id": response.headers.get("X-Generation-Id"),
        }


def synthesize_wavenet(access_token, project, text, voice):
    language_code = voice.split("-Wavenet-", 1)[0]
    payload = {
        "input": {"text": text},
        "voice": {"languageCode": language_code, "name": voice},
        "audioConfig": {"audioEncoding": "MP3"},
    }
    request = Request(
        GOOGLE_ENDPOINT,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
            "x-goog-user-project": project,
        },
    )
    started = time.perf_counter()
    with urlopen(request, timeout=60) as response:
        body = response.read()
    total_ms = (time.perf_counter() - started) * 1000
    result = json.loads(body)
    content = result.get("audioContent") if isinstance(result, dict) else None
    if not isinstance(content, str) or not content:
        raise ValueError("missing Google audioContent")
    audio = base64.b64decode(content, validate=True)
    return audio, {"total_ms": round(total_ms, 1)}


def generate(request_audio, record, attempts):
    for attempt in (1, 2):
        entry = {**record, "attempt": attempt}
        attempts.append(entry)
        try:
            audio, timing = request_audio()
        except HTTPError as error:
            with error:
                status = error.code
            entry["failure"] = f"HTTP {status}"
            if status in (401, 402, 403):
                return None, entry["failure"]
            if status != 429 and not 500 <= status <= 599:
                break
        except (URLError, OSError, http.client.HTTPException) as error:
            entry["failure"] = type(error).__name__
        except ValueError as error:
            entry["failure"] = str(error)
            break
        else:
            entry.update(timing)
            return audio, None
        if attempt == 1:
            time.sleep(2)
    return None, None


def run(key, output, speechify=False, wavenet_project=None):
    started_at = datetime.now(timezone.utc).isoformat()
    attempts = []
    results = []
    listening_rows = []
    stopped = None
    models = MODELS
    model_labels = "ABC"
    if speechify:
        models = (SPEECHIFY_MODEL,)
        model_labels = ("speechify",)
    if wavenet_project:
        wavenet_voices = {
            language: os.environ.get(f"TTS_VOICE_{language.upper()}", "").strip() or default
            for language, default in WAVENET_VOICES.items()
        }
        models = (("wavenet", "google-cloud", wavenet_voices),)
        model_labels = ("wavenet",)
    for sample, language, text in SAMPLES:
        labels = list(model_labels)
        random.SystemRandom().shuffle(labels)
        for label, (model, provider, voices) in zip(labels, models):
            voice = voices[language]
            record = {"sample": sample, "model": model, "provider": provider, "voice": voice}
            if wavenet_project:
                request_audio = partial(synthesize_wavenet, key, wavenet_project, text, voice)
            else:
                payload = {
                    "model": model,
                    "input": text,
                    "voice": voice,
                    "response_format": "mp3",
                    "provider": {"only": [provider], "allow_fallbacks": False},
                }
                if speechify:
                    payload["provider"]["options"] = {"speechify": {"language": language}}
                    record["language"] = language
                request_audio = partial(synthesize, key, payload)
            successful = []
            for repetition in range(1, REPETITIONS + 1):
                print(f"{sample}: {model} ({repetition}/{REPETITIONS})", file=sys.stderr)
                audio, stopped = generate(request_audio, {**record, "repetition": repetition}, attempts)
                if stopped:
                    break
                if audio is not None:
                    name = f"{sample}-{label}-{repetition}.mp3"
                    (output / name).write_bytes(audio)
                    attempts[-1]["file"] = name
                    successful.append(attempts[-1])
            if successful:
                listening_rows.append((sample, successful[0]["file"], text, "", "", ""))
            result = {
                **record,
                "successful_repetitions": len(successful),
                "failed_repetitions": repetition - len(successful),
                "median_first_byte_ms": None,
                "median_total_ms": None,
            }
            for metric in ("first_byte_ms", "total_ms"):
                values = [entry[metric] for entry in successful if metric in entry]
                if values:
                    result[f"median_{metric}"] = statistics.median(values)
            results.append(result)
            if stopped:
                break
        if stopped:
            break

    with (output / "listening.csv").open("w", encoding="utf-8", newline="") as file:
        rows = csv.writer(file)
        rows.writerow(("sample", "file", "text", "pronunciation_errors", "intelligibility_1_to_5", "naturalness_1_to_5"))
        rows.writerows(sorted(listening_rows))
    report = {"started_at": started_at, "stopped": stopped, "results": results, "attempts": attempts}
    (output / "timings.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if stopped:
        print(f"Stopped after {stopped}. Partial results: {output}", file=sys.stderr)
    elif any(result["failed_repetitions"] for result in results):
        print(f"Some repetitions failed. See {output / 'timings.json'}", file=sys.stderr)
    else:
        print(f"Generated {len(listening_rows)} listening samples in {output}")
    return int(bool(stopped or any(result["failed_repetitions"] for result in results)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="A new directory for audio, the listening sheet, and timings")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--speechify", action="store_true", help="Generate the same samples with Speechify Simba 3.5 only")
    mode.add_argument(
        "--wavenet",
        metavar="PROJECT_ID",
        help="Generate WaveNet samples with optional TTS_VOICE_JA and TTS_VOICE_EN overrides",
    )
    args = parser.parse_args()
    credential = "GOOGLE_CLOUD_ACCESS_TOKEN" if args.wavenet else "OPENROUTER_API_KEY"
    key = os.environ.get(credential, "").strip()
    if not key:
        parser.error(f"set {credential} in the environment")
    try:
        args.output.mkdir()
    except OSError as error:
        parser.error(str(error))
    return run(key, args.output, speechify=args.speechify, wavenet_project=args.wavenet)


if __name__ == "__main__":
    sys.exit(main())
