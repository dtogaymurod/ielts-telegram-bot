"""Pick a cover frame for a talking-head reel: mouth closed, eyes open, face in view, no hand over the face.

    python3 scripts/reel_cover.py <video.mp4> <out.jpg>

Prints the chosen time in seconds. Exit code 2 when no usable face frame is found
(the caller then falls back to its own choice).

Uses MediaPipe Face Landmarker blendshapes (jawOpen, eyeBlink*, gaze) to rank frames,
then Hand Landmarker on the best ones to skip a hand over the face. It is a fallback:
a cover picked by eye in the project thread ("cover" in the queue) always wins.
The models (~11 MB) are downloaded once into ~/.cache/reel-cover.
Needs: pip install mediapipe opencv-python-headless
"""
import os
import sys
import urllib.request

import cv2
import mediapipe as mp
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

MODELS = {
    'face_landmarker.task': 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
    'hand_landmarker.task': 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
}
CACHE = os.path.join(os.path.expanduser('~'), '.cache', 'reel-cover')


def model_path(name):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, name)
    if not os.path.exists(path):
        urllib.request.urlretrieve(MODELS[name], path)
    return path


def face_box(det):
    lm = det.face_landmarks[0]
    xs, ys = [p.x for p in lm], [p.y for p in lm]
    return min(xs), min(ys), max(xs), max(ys)


def hand_on_face(hands, box):
    x0, y0, x1, y1 = box
    pad = 0.05
    for h in hands.hand_landmarks:
        hx, hy = [p.x for p in h], [p.y for p in h]
        if min(hx) < x1 + pad and max(hx) > x0 - pad and min(hy) < y1 + pad and max(hy) > y0 - pad:
            return True
    return False


def score_frame(det):
    """Lower is better; None when the frame is not usable."""
    if not det.face_blendshapes:
        return None
    bs = {c.category_name: c.score for c in det.face_blendshapes[0]}
    lm = det.face_landmarks[0]
    ys = [p.y for p in lm]
    xs = [p.x for p in lm]
    face_h = max(ys) - min(ys)
    cx = (max(xs) + min(xs)) / 2
    if face_h < 0.12 or not 0.15 < cx < 0.85:        # face too small or off to the side
        return None
    blink = max(bs.get('eyeBlinkLeft', 0), bs.get('eyeBlinkRight', 0))
    if blink > 0.45:                                  # eyes (half) closed
        return None
    gap = abs(lm[13].y - lm[14].y) / face_h           # inner lips distance
    return (bs.get('jawOpen', 0) * 2 + gap * 10 + bs.get('mouthFunnel', 0) + bs.get('mouthPucker', 0) * 0.5
            + blink * 0.5 + bs.get('mouthSmileLeft', 0) * -0.1
            + 0.3 * sum(bs.get(k, 0) for k in ('eyeLookOutLeft', 'eyeLookInLeft', 'eyeLookUpLeft', 'eyeLookDownLeft')))


def main(src, out):
    cap = cv2.VideoCapture(src)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30
    total = cap.get(cv2.CAP_PROP_FRAME_COUNT) / fps
    end = min(total * 0.7, 45.0)
    opts = vision.FaceLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=model_path('face_landmarker.task')),
        running_mode=vision.RunningMode.IMAGE,
        output_face_blendshapes=True, num_faces=1)
    scored = []
    every = max(1, round(fps * 0.2))                  # look at 5 frames a second
    with vision.FaceLandmarker.create_from_options(opts) as lmk:
        i = 0
        while i / fps < end:
            if not cap.grab():
                break
            t = i / fps
            i += 1
            if t < 0.6 or (i - 1) % every:
                continue
            ok, frame = cap.retrieve()
            if not ok:
                break
            small = cv2.resize(frame, (360, int(360 * frame.shape[0] / frame.shape[1])))
            rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB)
            det = lmk.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
            s = score_frame(det)
            if s is not None:
                scored.append((s, t, rgb, face_box(det)))
    scored.sort(key=lambda x: x[0])
    best = scored[0][:2] if scored else None
    hopts = vision.HandLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=model_path('hand_landmarker.task')),
        running_mode=vision.RunningMode.IMAGE, num_hands=2,
        min_hand_detection_confidence=0.2, min_hand_presence_confidence=0.2)
    with vision.HandLandmarker.create_from_options(hopts) as hands:
        for s, t, rgb, box in scored[:30]:
            if not hand_on_face(hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)), box):
                best = (s, t)
                break
    if best is None:
        sys.exit(2)
    cap.set(cv2.CAP_PROP_POS_MSEC, best[1] * 1000)
    ok, frame = cap.read()
    if not ok:
        sys.exit(2)
    cv2.imwrite(out, frame, [cv2.IMWRITE_JPEG_QUALITY, 94])
    print(f'{best[1]:.2f}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
