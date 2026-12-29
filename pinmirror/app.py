import secrets
import threading
import time
from flask import Flask, jsonify, render_template, request
from flask_socketio import SocketIO, emit

app = Flask(__name__)
app.config["SECRET_KEY"] = secrets.token_hex(32)

socketio = SocketIO(app, async_mode="threading", ping_interval=15, ping_timeout=40)

PIN_TTL = 60            # seconds before waiting PIN rotates
JOIN_GRACE = 35         # seconds to approve screen share picker
RECONNECT_GRACE = 120   # seconds session stays alive if screen turns off / drops
MAX_WRONG_TRIES = 5
WRONG_WINDOW = 30
COOLDOWN_SEC = 15

state_lock = threading.Lock()
rooms = {}            # room_id -> room dict
pin_to_room = {}      # "4829" -> room_id
sid_to_room = {}      # socket_id -> (room_id, role)
wrong_attempts = {}   # client_ip -> rate-limit state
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
    old_s_sid = room.get("sender_sid")
    if old_s_sid and sid_to_room.get(old_s_sid, (None,))[0] == room["id"]:
        sid_to_room.pop(old_s_sid, None)
    new_pin = generate_unique_pin()
    room["pin"] = new_pin
    room["expires_at"] = now + PIN_TTL
    room["status"] = "waiting"
    room["sender_sid"] = None
    room["sender_token"] = None
    room["sender_disconnected_at"] = None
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
    for key in ("receiver_sid", "sender_sid"):
        sid = room.get(key)
        if sid and sid_to_room.get(sid, (None,))[0] == room_id:
            sid_to_room.pop(sid, None)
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
        to_notify_end = []

        with state_lock:
            for room in list(rooms.values()):
                r_disc = room.get("receiver_disconnected_at")
                s_disc = room.get("sender_disconnected_at")

                # Receiver away longer than reconnect grace -> close room
                if r_disc is not None and (now - r_disc) >= RECONNECT_GRACE:
                    old_sender = room.get("sender_sid")
                    destroy_room_locked(room["id"])
                    if old_sender:
                        to_notify_end.append((old_sender, "Board disconnected for too long."))
                    continue

                # Sender away longer than reconnect grace -> rotate PIN on board
                if s_disc is not None and (now - s_disc) >= RECONNECT_GRACE:
                    r_sid = room.get("receiver_sid")
                    new_pin, exp = rotate_room_pin_locked(room, now)
                    if r_sid:
                        to_notify_pin.append((r_sid, new_pin, exp, "sender_left"))
                    continue

                # Normal waiting PIN rotation
                if room["status"] == "waiting" and r_disc is None and now >= room["expires_at"]:
                    new_pin, exp = rotate_room_pin_locked(room, now)
                    if room.get("receiver_sid"):
                        to_notify_pin.append((room["receiver_sid"], new_pin, exp, "expired"))

                # Join picker timed out
                elif (
                    room["status"] == "joining"
                    and s_disc is None
                    and room["joining_deadline"] is not None
                    and now >= room["joining_deadline"]
                ):
                    old_sender = room.get("sender_sid")
                    r_sid = room.get("receiver_sid")
                    new_pin, exp = rotate_room_pin_locked(room, now)
                    if r_sid:
                        to_notify_pin.append((r_sid, new_pin, exp, "join_timeout"))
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
        for s_sid, msg in to_notify_end:
            socketio.emit("session_ended", {"message": msg}, to=s_sid)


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
        receiver_token = secrets.token_urlsafe(18)
        pin = generate_unique_pin()
        room = {
            "id": room_id,
            "pin": pin,
            "receiver_sid": sid,
            "receiver_token": receiver_token,
            "receiver_disconnected_at": None,
            "sender_sid": None,
            "sender_token": None,
            "sender_disconnected_at": None,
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
        {
            "room_id": room_id,
            "token": receiver_token,
            "pin": pin,
            "expires_at": now + PIN_TTL,
            "server_now": now,
            "ttl": PIN_TTL,
        },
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
        notify_sender = room.get("sender_sid")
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
        emit("session_ended", {"message": "Board ended the session."}, to=notify_sender)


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
                if old_r.get("receiver_sid"):
                    socketio.emit(
                        "pin_updated",
                        {"pin": new_p, "expires_at": new_e, "server_now": now, "ttl": PIN_TTL, "reason": "reset"},
                        to=old_r["receiver_sid"],
                    )

        wrong_attempts.pop(ip, None)

        sender_token = secrets.token_urlsafe(18)
        room["status"] = "joining"
        room["sender_sid"] = sid
        room["sender_token"] = sender_token
        room["sender_disconnected_at"] = None
        room["joining_deadline"] = now + JOIN_GRACE
        sid_to_room[sid] = (room_id, "sender")
        receiver_sid = room.get("receiver_sid")

    emit("pin_accepted", {"room_id": room_id, "token": sender_token, "grace_sec": JOIN_GRACE})
    if receiver_sid:
        emit("sender_joining", {"room_id": room_id}, to=receiver_sid)


@socketio.on("resume_session")
def on_resume_session(data):
    """Restore an active room after screen off / Wi-Fi blip without forcing a new PIN."""
    sid = request.sid
    now = time.time()
    room_id = str((data or {}).get("room_id", ""))
    role = str((data or {}).get("role", ""))
    token = str((data or {}).get("token", ""))

    notify_peer = None
    with state_lock:
        room = rooms.get(room_id)
        if not room or role not in ("sender", "receiver") or not token:
            emit("resume_failed", {"message": "Session expired."})
            return

        expected = room.get("sender_token") if role == "sender" else room.get("receiver_token")
        if not expected or not secrets.compare_digest(str(expected), token):
            emit("resume_failed", {"message": "Session invalid."})
            return

        # Rebind socket id
        old_key = "sender_sid" if role == "sender" else "receiver_sid"
        disc_key = "sender_disconnected_at" if role == "sender" else "receiver_disconnected_at"
        old_sid = room.get(old_key)
        if old_sid and old_sid != sid and sid_to_room.get(old_sid, (None,))[0] == room_id:
            sid_to_room.pop(old_sid, None)

        room[old_key] = sid
        room[disc_key] = None
        sid_to_room[sid] = (room_id, role)

        peer_sid = room.get("receiver_sid") if role == "sender" else room.get("sender_sid")
        peer_disc = room.get("receiver_disconnected_at") if role == "sender" else room.get("sender_disconnected_at")
        peer_online = bool(peer_sid and peer_disc is None)

        status = room["status"]
        pin = room["pin"]
        exp = room["expires_at"]
        if status == "joining":
            room["joining_deadline"] = now + JOIN_GRACE
        if peer_online and status == "connected":
            notify_peer = (peer_sid, role)

    emit(
        "session_resumed",
        {
            "role": role,
            "room_id": room_id,
            "status": status,
            "peer_online": peer_online,
            "pin": pin,
            "expires_at": exp,
            "server_now": now,
            "ttl": PIN_TTL,
            "renegotiate": bool(peer_online and status == "connected"),
        },
    )
    if notify_peer:
        p_sid, resumed_role = notify_peer
        emit("peer_reconnected", {"role": resumed_role}, to=p_sid)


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
                r_sid = room.get("receiver_sid")
                new_pin, exp = rotate_room_pin_locked(room, now)
                if r_sid:
                    notify_receiver = (r_sid, new_pin, exp)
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
        target = room.get("receiver_sid")
    if target:
        emit(
            "stream_meta",
            {
                "has_audio": bool((data or {}).get("has_audio")),
                "quality": str((data or {}).get("quality", "Auto"))[:16],
            },
            to=target,
        )


@socketio.on("request_reoffer")
def on_request_reoffer():
    """Receiver asks sender to resend a fresh WebRTC offer (blank screen / wake recovery)."""
    sid = request.sid
    with state_lock:
        entry = sid_to_room.get(sid)
        if not entry or entry[1] != "receiver":
            return
        room = rooms.get(entry[0])
        if not room or room.get("receiver_sid") != sid:
            return
        target = room.get("sender_sid")
    if target:
        emit("request_reoffer", {}, to=target)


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
        target = room.get("receiver_sid")
    if target:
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
        target = room.get("sender_sid")
    if target:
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
            target = room.get("receiver_sid")
        elif role == "receiver" and room.get("receiver_sid") == sid:
            target = room.get("sender_sid")
        else:
            return
    if target:
        emit("webrtc_ice", {"candidate": (data or {}).get("candidate")}, to=target)


@socketio.on("stop_session")
def on_stop_session():
    """Explicit logout / stop: no reconnect grace, tear down immediately."""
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
            r_sid = room.get("receiver_sid")
            new_pin, exp = rotate_room_pin_locked(room, now)
            if r_sid:
                notify_receiver = (r_sid, new_pin, exp)
        elif role == "receiver":
            s_sid = room.get("sender_sid")
            r_sid = room.get("receiver_sid")
            new_pin, exp = rotate_room_pin_locked(room, now)
            if s_sid:
                notify_sender = s_sid
            if r_sid:
                notify_receiver = (r_sid, new_pin, exp)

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
    """Keep active sessions alive during RECONNECT_GRACE so screen-off never forces re-login."""
    sid = request.sid
    now = time.time()
    notify_away = None
    notify_pin = None

    with state_lock:
        entry = sid_to_room.pop(sid, None)
        if not entry:
            return
        room_id, role = entry
        room = rooms.get(room_id)
        if not room:
            return

        if role == "receiver" and room.get("receiver_sid") == sid:
            if room["status"] == "waiting":
                destroy_room_locked(room_id)
            else:
                room["receiver_sid"] = None
                room["receiver_disconnected_at"] = now
                if room.get("sender_sid"):
                    notify_away = (room["sender_sid"], "Board screen went off — holding session for 2 min…")

        elif role == "sender" and room.get("sender_sid") == sid:
            if room["status"] == "connected":
                room["sender_sid"] = None
                room["sender_disconnected_at"] = now
                if room.get("receiver_sid"):
                    notify_away = (room["receiver_sid"], "Presenter paused / screen off — reconnecting…")
            else:
                r_sid = room.get("receiver_sid")
                new_pin, exp = rotate_room_pin_locked(room, now)
                if r_sid:
                    notify_pin = (r_sid, new_pin, exp)

    if notify_away:
        target, msg = notify_away
        emit("peer_temporarily_away", {"message": msg}, to=target)
    if notify_pin:
        r_sid, new_pin, exp = notify_pin
        emit(
            "pin_updated",
            {"pin": new_pin, "expires_at": exp, "server_now": now, "ttl": PIN_TTL, "reason": "sender_left"},
            to=r_sid,
        )


if __name__ == "__main__":
    socketio.run(app, host="0.0.0.0", port=5000, debug=False)
