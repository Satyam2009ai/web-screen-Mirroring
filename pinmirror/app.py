import secrets
import threading
import time
from flask import Flask, jsonify, render_template, request
from flask_socketio import SocketIO, emit

app = Flask(__name__)
app.config["SECRET_KEY"] = secrets.token_hex(32)

socketio = SocketIO(app, async_mode="threading", ping_interval=20, ping_timeout=40)

PIN_TTL = 60          # seconds before auto-rotate
JOIN_GRACE = 30       # seconds allowed to finish screen picker / WebRTC handshake
MAX_WRONG_TRIES = 5   # attempts per window
WRONG_WINDOW = 30     # seconds
COOLDOWN_SEC = 15     # block time after too many wrong tries

state_lock = threading.Lock()
rooms = {}            # room_id -> room dict
pin_to_room = {}      # "4829" -> room_id
sid_to_room = {}      # socket_id -> (room_id, role)
wrong_attempts = {}   # client_ip -> {"count": int, "first_ts": float, "blocked_until": float}
rotator_started = False


def get_client_ip():
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.remote_addr or "unknown"


def generate_unique_pin():
    for _ in range(200):
        pin = f"{secrets.randbelow(10000):04d}"
        if pin not in pin_to_room:
            return pin
    for num in range(10000):
        pin = f"{num:04d}"
        if pin not in pin_to_room:
            return pin
    raise RuntimeError("No free PIN available")


def rotate_room_pin_locked(room, now):
    old_pin = room.get("pin")
    if old_pin and pin_to_room.get(old_pin) == room["id"]:
        del pin_to_room[old_pin]
    new_pin = generate_unique_pin()
    room["pin"] = new_pin
    room["expires_at"] = now + PIN_TTL
    room["status"] = "waiting"
    room["sender_sid"] = None
    room["joining_deadline"] = None
    pin_to_room[new_pin] = room["id"]
    return new_pin, room["expires_at"]


def destroy_room_locked(room_id):
    room = rooms.pop(room_id, None)
    if not room:
        return None
    pin = room.get("pin")
    if pin and pin_to_room.get(pin) == room_id:
        del pin_to_room[pin]
    r_sid = room.get("receiver_sid")
    s_sid = room.get("sender_sid")
    if r_sid and sid_to_room.get(r_sid, (None,))[0] == room_id:
        sid_to_room.pop(r_sid, None)
    if s_sid and sid_to_room.get(s_sid, (None,))[0] == room_id:
        sid_to_room.pop(s_sid, None)
    return room


def start_rotator_once():
    global rotator_started
    with state_lock:
        if rotator_started:
            return
        rotator_started = True
    socketio.start_background_task(pin_rotation_loop)


def pin_rotation_loop():
    while True:
        socketio.sleep(1)
        now = time.time()
        to_notify_pin = []
        to_notify_timeout = []

        with state_lock:
            for room in list(rooms.values()):
                if room["status"] == "waiting" and now >= room["expires_at"]:
                    new_pin, exp = rotate_room_pin_locked(room, now)
                    to_notify_pin.append((room["receiver_sid"], new_pin, exp, "expired"))
                elif (
                    room["status"] == "joining"
                    and room["joining_deadline"] is not None
                    and now >= room["joining_deadline"]
                ):
                    old_sender = room["sender_sid"]
                    if old_sender and sid_to_room.get(old_sender, (None,))[0] == room["id"]:
                        sid_to_room.pop(old_sender, None)
                    new_pin, exp = rotate_room_pin_locked(room, now)
                    to_notify_pin.append((room["receiver_sid"], new_pin, exp, "join_timeout"))
                    if old_sender:
                        to_notify_timeout.append(old_sender)

            for ip, rec in list(wrong_attempts.items()):
                if now > rec["blocked_until"] and (now - rec["first_ts"]) > WRONG_WINDOW * 2:
                    del wrong_attempts[ip]

        for r_sid, new_pin, exp, reason in to_notify_pin:
            socketio.emit(
                "pin_updated",
                {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": reason},
                to=r_sid,
            )
        for s_sid in to_notify_timeout:
            socketio.emit(
                "join_timeout",
                {"message": "Connection timed out. Please re-enter the new PIN."},
                to=s_sid,
            )


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/health")
def health():
    return jsonify({"status": "ok"}), 200


@socketio.on("connect")
def on_connect():
    start_rotator_once()


@socketio.on("receiver_create")
def on_receiver_create():
    start_rotator_once()
    sid = request.sid
    now = time.time()
    notify_old_sender = None

    with state_lock:
        prev = sid_to_room.pop(sid, None)
        if prev:
            old_room = destroy_room_locked(prev[0])
            if old_room and old_room.get("sender_sid"):
                notify_old_sender = old_room["sender_sid"]

        room_id = secrets.token_urlsafe(12)
        pin = generate_unique_pin()
        room = {
            "id": room_id,
            "pin": pin,
            "receiver_sid": sid,
            "sender_sid": None,
            "status": "waiting",
            "expires_at": now + PIN_TTL,
            "joining_deadline": None,
        }
        rooms[room_id] = room
        pin_to_room[pin] = room_id
        sid_to_room[sid] = (room_id, "receiver")

    if notify_old_sender:
        emit("session_ended", {"message": "Board reset the session."}, to=notify_old_sender)

    emit(
        "room_created",
        {"room_id": room_id, "pin": pin, "expires_at": now + PIN_TTL, "server_now": now, "ttl": PIN_TTL},
    )


@socketio.on("receiver_refresh_pin")
def on_receiver_refresh_pin():
    sid = request.sid
    now = time.time()
    notify_sender = None
    payload = None

    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry or entry[1] != "receiver":
            return
        room = rooms.get(entry[0])
        if not room:
            return
        if room.get("sender_sid"):
            notify_sender = room["sender_sid"]
            sid_to_room.pop(notify_sender, None)
        new_pin, exp = rotate_room_pin_locked(room, now)
        payload = {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": "manual"}

    if notify_sender:
        emit("session_ended", {"message": "Board refreshed the PIN."}, to=notify_sender)
    emit("pin_updated", payload)


@socketio.on("receiver_close")
def on_receiver_close():
    sid = request.sid
    notify_sender = None
    with state_lock:
        entry = sid_to_room.pop(sid, None)
        if entry and entry[1] == "receiver":
            old_room = destroy_room_locked(entry[0])
            if old_room and old_room.get("sender_sid"):
                notify_sender = old_room["sender_sid"]
    if notify_sender:
        emit("session_ended", {"message": "Board closed the session."}, to=notify_sender)


@socketio.on("sender_join_pin")
def on_sender_join_pin(data):
    sid = request.sid
    ip = get_client_ip()
    now = time.time()
    pin = str((data or {}).get("pin", "")).strip()

    with state_lock:
        rec = wrong_attempts.get(ip)
        if rec and now < rec["blocked_until"]:
            wait_s = max(1, int(rec["blocked_until"] - now))
            emit("pin_rejected", {"message": f"Too many tries. Wait {wait_s}s.", "cooldown": wait_s})
            return

        if not (len(pin) == 4 and pin.isdigit()):
            emit("pin_rejected", {"message": "Enter a valid 4-digit PIN."})
            return

        room_id = pin_to_room.get(pin)
        room = rooms.get(room_id) if room_id else None

        if not room or room["status"] != "waiting" or now >= room["expires_at"]:
            if not rec or (now - rec["first_ts"]) > WRONG_WINDOW:
                rec = {"count": 1, "first_ts": now, "blocked_until": 0}
            else:
                rec["count"] += 1
            if rec["count"] >= MAX_WRONG_TRIES:
                rec["blocked_until"] = now + COOLDOWN_SEC
                rec["count"] = 0
                wrong_attempts[ip] = rec
                emit(
                    "pin_rejected",
                    {"message": f"Too many wrong PINs. Wait {COOLDOWN_SEC}s.", "cooldown": COOLDOWN_SEC},
                )
                return
            wrong_attempts[ip] = rec
            if room and room["status"] != "waiting":
                emit("pin_rejected", {"message": "This board is already in use."})
            else:
                emit("pin_rejected", {"message": "PIN expired or invalid."})
            return

        prev = sid_to_room.pop(sid, None)
        if prev and prev[1] == "sender":
            old_r = rooms.get(prev[0])
            if old_r and old_r.get("sender_sid") == sid:
                new_p, new_e = rotate_room_pin_locked(old_r, now)
                socketio.emit(
                    "pin_updated",
                    {"pin": new_p, "expires_at": new_e, "server_now": now, "ttl": PIN_TTL, "reason": "reset"},
                    to=old_r["receiver_sid"],
                )

        wrong_attempts.pop(ip, None)

        room["status"] = "joining"
        room["sender_sid"] = sid
        room["joining_deadline"] = now + JOIN_GRACE
        sid_to_room[sid] = (room_id, "sender")
        receiver_sid = room["receiver_sid"]

    emit("pin_accepted", {"room_id": room_id, "grace_sec": JOIN_GRACE})
    emit("sender_joining", {"room_id": room_id}, to=receiver_sid)


@socketio.on("sender_cancel")
def on_sender_cancel():
    sid = request.sid
    now = time.time()
    notify_receiver = None
    with state_lock:
        entry = sid_to_room.pop(sid, None)
        if entry and entry[1] == "sender":
            room = rooms.get(entry[0])
            if room and room.get("sender_sid") == sid:
                new_pin, exp = rotate_room_pin_locked(room, now)
                notify_receiver = (room["receiver_sid"], new_pin, exp)
    if notify_receiver:
        r_sid, new_pin, exp = notify_receiver
        emit(
            "pin_updated",
            {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": "cancelled"},
            to=r_sid,
        )


@socketio.on("stream_meta")
def on_stream_meta(data):
    sid = request.sid
    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry or entry[1] != "sender":
            return
        room = rooms.get(entry[0])
        if not room or room.get("sender_sid") != sid:
            return
        target = room["receiver_sid"]
    emit(
        "stream_meta",
        {
            "has_audio": bool((data or {}).get("has_audio")),
            "quality": str((data or {}).get("quality", "1080p"))[:10],
        },
        to=target,
    )


@socketio.on("webrtc_offer")
def on_webrtc_offer(data):
    sid = request.sid
    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry or entry[1] != "sender":
            return
        room = rooms.get(entry[0])
        if not room or room.get("sender_sid") != sid:
            return
        target = room["receiver_sid"]
    emit("webrtc_offer", {"sdp": (data or {}).get("sdp")}, to=target)


@socketio.on("webrtc_answer")
def on_webrtc_answer(data):
    sid = request.sid
    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry or entry[1] != "receiver":
            return
        room = rooms.get(entry[0])
        if not room or room.get("receiver_sid") != sid or not room.get("sender_sid"):
            return
        room["status"] = "connected"
        room["joining_deadline"] = None
        target = room["sender_sid"]
    emit("webrtc_answer", {"sdp": (data or {}).get("sdp")}, to=target)


@socketio.on("webrtc_ice")
def on_webrtc_ice(data):
    sid = request.sid
    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry:
            return
        room_id, role = entry
        room = rooms.get(room_id)
        if not room:
            return
        if role == "sender" and room.get("sender_sid") == sid:
            target = room["receiver_sid"]
        elif role == "receiver" and room.get("receiver_sid") == sid:
            target = room.get("sender_sid")
        else:
            return
    if target:
        emit("webrtc_ice", {"candidate": (data or {}).get("candidate")}, to=target)


@socketio.on("stop_session")
def on_stop_session():
    sid = request.sid
    now = time.time()
    notify_receiver = None
    notify_sender = None

    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry:
            return
        room_id, role = entry
        room = rooms.get(room_id)
        if not room:
            sid_to_room.pop(sid, None)
            return

        if role == "sender":
            sid_to_room.pop(sid, None)
            new_pin, exp = rotate_room_pin_locked(room, now)
            notify_receiver = (room["receiver_sid"], new_pin, exp)
        elif role == "receiver":
            s_sid = room.get("sender_sid")
            if s_sid:
                sid_to_room.pop(s_sid, None)
                notify_sender = s_sid
            new_pin, exp = rotate_room_pin_locked(room, now)
            notify_receiver = (room["receiver_sid"], new_pin, exp)

    if notify_sender:
        emit("session_ended", {"message": "Board ended the screen share."}, to=notify_sender)
    if notify_receiver:
        r_sid, new_pin, exp = notify_receiver
        emit(
            "pin_updated",
            {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": "stopped"},
            to=r_sid,
        )


@socketio.on("disconnect")
def on_disconnect():
    sid = request.sid
    now = time.time()
    notify_receiver = None
    notify_sender = None

    with state_lock:
        entry = sid_to_room.pop(sid, None)
        if not entry:
            return
        room_id, role = entry
        if role == "receiver":
            old_room = destroy_room_locked(room_id)
            if old_room and old_room.get("sender_sid"):
                notify_sender = old_room["sender_sid"]
        elif role == "sender":
            room = rooms.get(room_id)
            if room and room.get("sender_sid") == sid:
                new_pin, exp = rotate_room_pin_locked(room, now)
                notify_receiver = (room["receiver_sid"], new_pin, exp)

    if notify_sender:
        emit("session_ended", {"message": "Board disconnected."}, to=notify_sender)
    if notify_receiver:
        r_sid, new_pin, exp = notify_receiver
        emit(
            "pin_updated",
            {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": "sender_left"},
            to=r_sid,
        )


if __name__ == "__main__":
    socketio.run(app, host="0.0.0.0", port=5000, debug=False)
