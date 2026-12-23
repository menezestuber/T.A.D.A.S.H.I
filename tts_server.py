import os
import re
import tempfile
import traceback
import numpy as np
import soundfile as sf
import torch
import torchaudio
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

# Patch para PyTorch 2.6+ / 2.11+ (permite carregar o checkpoint do XTTS v2)
_original_torch_load = torch.load
def _patched_torch_load(*args, **kwargs):
    kwargs["weights_only"] = False
    return _original_torch_load(*args, **kwargs)
torch.load = _patched_torch_load

# Patch para evitar TorchCodec / load_with_torchcodec ao ler WAV no torchaudio
def _soundfile_load(
    filepath,
    frame_offset=0,
    num_frames=-1,
    normalize=True,
    channels_first=True,
    format=None,
    buffer_size=4096,
    backend=None,
):
    data, sr = sf.read(filepath, dtype="float32", always_2d=True)
    if frame_offset:
        data = data[frame_offset:]
    if num_frames is not None and num_frames >= 0:
        data = data[:num_frames]
    tensor = torch.from_numpy(data)
    if channels_first:
        tensor = tensor.T.contiguous()
    return tensor, sr

torchaudio.load = _soundfile_load

from TTS.api import TTS

os.environ.setdefault("COQUI_TOS_AGREED", "1")

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
DEFAULT_REF = r"C:\JarVS\VoiceS\ref.wav"

print(f"Carregando XTTS v2 em {DEVICE}...")
tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(DEVICE)
print("XTTS v2 pronto.")

app = FastAPI()

class TTSRequest(BaseModel):
    text: str
    language: str = "pt"
    speaker_wav: str | None = None

def _clean_text(raw: str) -> str:
    text = re.sub(r"[\[\]`*#]+", " ", raw or "")
    text = re.sub(r"\s+", " ", text).strip()
    if text and text[-1] not in ".!?":
        text += "."
    return text

def _smooth_wav_tail(wav_path: str, fade_ms: float = 35.0, pad_ms: float = 220.0) -> None:
    data, sr = sf.read(wav_path, dtype="float32", always_2d=True)
    if data.size == 0:
        return
    data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)

    fade_samples = min(len(data), int(sr * (fade_ms / 1000.0)))
    if fade_samples > 1:
        ramp = np.linspace(1.0, 0.0, fade_samples, dtype=np.float32)[:, None]
        data[-fade_samples:] *= ramp

    pad_samples = int(sr * (pad_ms / 1000.0))
    if pad_samples > 0:
        pad = np.zeros((pad_samples, data.shape[1]), dtype=np.float32)
        data = np.vstack([data, pad])

    sf.write(wav_path, data, sr, subtype="PCM_16")

@app.post("/tts_to_audio")
def tts_to_audio(req: TTSRequest):
    ref_path = req.speaker_wav or DEFAULT_REF
    if not os.path.exists(ref_path):
        raise HTTPException(status_code=400, detail=f"Áudio de referência não encontrado: {ref_path}")

    text = _clean_text(req.text)
    if not text:
        raise HTTPException(status_code=400, detail="Texto vazio.")

    fd, out_path = tempfile.mkstemp(suffix=".wav")
    os.close(fd)

    try:
        tts.tts_to_file(
            text=text,
            speaker_wav=ref_path,
            language=req.language or "pt",
            file_path=out_path,
            split_sentences=True,
        )
        _smooth_wav_tail(out_path)
        return FileResponse(out_path, media_type="audio/wav", filename="tts.wav")
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))