"""Disposable TUI driver. Configuration arrives over stdin, not command arguments."""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

config = json.loads(sys.stdin.readline())
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, config.get("columns", 120), 0, 0))
child = subprocess.Popen(config["args"], cwd=config["cwd"], env=config["env"],
                         stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
output = bytearray()
try:
    deadline = time.monotonic() + config.get("timeoutSeconds", 45)
    sent = False
    next_attempt = time.monotonic() + 5
    notified = False
    new_chat_sent = False
    enrolment_steps = set()
    while child.poll() is None and time.monotonic() < deadline:
        if config.get("passiveUntil") and os.path.exists(config["passiveUntil"]):
            notified = True
            break
        if select.select([master], [], [], 0.1)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            output.extend(chunk)
            if len(output) > 200000:
                del output[:-100000]
            if b"\x1b[6n" in chunk:
                os.write(master, b"\x1b[1;1R")
        if config.get("passiveEvent") and os.path.exists(config["evidenceFile"]):
            with open(config["evidenceFile"], encoding="utf-8") as handle:
                events = [json.loads(line) for line in handle if line.strip()]
            event = next((event for event in events if all(event.get(key) == value
                         for key, value in config["passiveEvent"].items())), None)
            if (event and (not config.get("outputField") or str(event[config["outputField"]]).encode("utf-8") in output)
                    and (not config.get("screenIncludes") or config["screenIncludes"].encode("utf-8") in output)):
                notified = True
                break
        if (config.get("enrol") or config.get("attach")) and time.monotonic() >= next_attempt and os.path.exists(config["evidenceFile"]):
            command = b"/enrol" if config.get("enrol") else b"/attach"
            os.write(master, b"\x15" + command)
            time.sleep(0.5)
            os.write(master, b"\r")
            sent = True
            next_attempt = time.monotonic() + 5
        if sent and os.path.exists(config["evidenceFile"]):
            with open(config["evidenceFile"], encoding="utf-8") as handle:
                evidence = handle.read()
                for step, keys in [("enrolment_name", b"TUI fixture agent\r"), ("enrolment_confirm", b"\r"),
                                   ("enrolment_remote_prompt", b"\r" if config.get("matrixRemote") else b"\x1b")]:
                    if ('"type":"' + step + '"') in evidence and step not in enrolment_steps:
                        time.sleep(0.5)
                        os.write(master, keys)
                        enrolment_steps.add(step)
                        next_attempt = deadline
                done = '"type":"receiver_attached"'
                if config.get("autoNewChat") and done in evidence and not new_chat_sent:
                    time.sleep(0.5)
                    with open(config["newChatTrigger"], "w", encoding="utf-8") as trigger:
                        trigger.write("create")
                    new_chat_sent = True
                attachment_ready = True
                if config.get("requireAttachmentSidebar"):
                    events = [json.loads(line) for line in evidence.splitlines() if line.strip()]
                    receipts = [event for event in events if event.get("type") == "receiver_attached"]
                    attachment_ready = bool(receipts) and any(event.get("type") == "attachment_sidebar" and event.get("state") == "attached"
                        and event.get("sessionId") == receipts[-1].get("sessionId") for event in events)
                if done in evidence and attachment_ready and (not config.get("autoNewChat") or evidence.count('"type":"receiver_attached"') >= 2):
                    notified = True
                    if not config.get("passiveUntil"):
                        break
                    next_attempt = deadline
    # Optional private installed-package rendering evidence, always redacted.
    if config.get("outputFile"):
        text = output.decode("utf-8", errors="replace")
        for secret in config.get("redact", []):
            text = text.replace(secret, "[redacted]")
        fd = os.open(config["outputFile"], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
    # Only surface terminal output on failure, with credentials redacted.
    if not notified:
        text = output.decode("utf-8", errors="replace")
        for secret in config.get("redact", []):
            text = text.replace(secret, "[redacted]")
        print(text[-6000:], file=sys.stderr)
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    os.close(master)
sys.exit(0 if notified else 1)
