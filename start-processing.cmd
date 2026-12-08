@echo off
setlocal
cd /d "%~dp0"
set "QWEN_RUN=%~1"
if not defined QWEN_RUN set "QWEN_RUN=%~dp0qwen-runtime"
if not exist "%QWEN_RUN%\sd-server.exe" goto missing
for %%F in (
  qwen-image-edit-2511-Q2_K.gguf
  Qwen2.5-VL-7B-Instruct.Q2_K.gguf
  Qwen2.5-VL-7B-Instruct.mmproj-Q8_0.gguf
  qwen_image_vae.safetensors
  Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors
) do if not exist "%QWEN_RUN%\models\%%F" goto missing
for %%F in ("%QWEN_RUN%\models\qwen-image-edit-2511-Q2_K.gguf") do if not "%%~zF"=="7468022368" goto missing
for %%F in ("%QWEN_RUN%\models\Qwen2.5-VL-7B-Instruct.Q2_K.gguf") do if not "%%~zF"=="3015939072" goto missing

if not defined PHOTO_QWEN_PORT set "PHOTO_QWEN_PORT=17850"
if not defined PHOTO_QWEN_DEVICE set "PHOTO_QWEN_DEVICE=vulkan1"
set "PHOTO_QWEN_LIGHTNING=1"
start "urc24-qwen-image" /min /d "%QWEN_RUN%" "%QWEN_RUN%\sd-server.exe" ^
  --listen-ip 127.0.0.1 --listen-port %PHOTO_QWEN_PORT% ^
  --diffusion-model models\qwen-image-edit-2511-Q2_K.gguf ^
  --llm models\Qwen2.5-VL-7B-Instruct.Q2_K.gguf ^
  --llm_vision models\Qwen2.5-VL-7B-Instruct.mmproj-Q8_0.gguf ^
  --vae models\qwen_image_vae.safetensors --lora-model-dir models ^
  --backend diffusion=%PHOTO_QWEN_DEVICE%,te=%PHOTO_QWEN_DEVICE%,vae=cpu ^
  --params-backend diffusion=disk,te=cpu,vae=cpu --mmap --max-vram -0.5 ^
  --flash-attn auto,vae=off --lora-apply-mode at_runtime ^
  --model-args qwen_image_zero_cond_t=true --flow-shift 3 --steps 4 --cfg-scale 1 --sampling-method euler
node process-lan.mjs
exit /b %errorlevel%

:missing
echo Qwen Image Edit runtime or weights are missing or incomplete. See README.md.
exit /b 1
