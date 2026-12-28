"""Other ways round each promise, and what happens when a part of the door breaks."""
import errno
import http.server
import importlib.util
import json
import threading
from pathlib import Path

import pytest

from agent_front_door import consent_core as cc
from agent_front_door import identity as idm
from agent_front_door.door import Refused, clean_note
from tests.test_door import CALL, ROOT, door, stranger, verified  # noqa: F401  (door is a fixture)
from tests.test_identity import CAROL, check, env, signed  # noqa: F401


@pytest.mark.parametrize("link", ["https://evil.example/x", "www.evil.example", "bit.ly/abc", "t.me/evil", "evil.dev/pay",
                                  "evil.com", "tg://resolve?domain=x", "EVIL.IO:8080/a"])
def test_links_are_removed_from_notes(link):
    assert link not in clean_note("see %s now" % link)


@pytest.mark.parametrize("text", ["Call at 2.30 p.m. please", "e.g. records and/or intake", "We have 3.5 staff."])
def test_plain_words_survive(text):
    assert clean_note(text) == text


def test_a_link_cannot_hide_in_a_name(door):
    with pytest.raises(Refused):
        door.caller("evil.dev/pay", "m", "Dana Ruiz")


def test_never_list_also_reads_the_names(door):
    r = door.act("leave_lead", stranger(door), dict(CALL, note="hi", name="Refund Dana"))
    assert r["reason"] == "always_denied"


def test_same_domain_different_agent_name_cannot_pass_the_open_cap(door):
    notes = ["records and intake", "missed calls on weekends", "follow up with new families"]
    got = [door.act("request_call", verified(door, agent="agent%d" % i), dict(CALL, note=n))["reason"] for i, n in enumerate(notes)]
    assert got[-1] == "too_many_pending"


def test_hourly_cap_follows_the_person_across_agent_names(door):
    got = [door.act("leave_lead", stranger(door, agent="a%d" % i), dict(CALL, note="n%d" % i))["reason"] for i in range(6)]
    assert got[:5] == ["allow_list"] * 5 and got[5] == "rate_limited"


def test_only_the_caller_that_asked_can_collect(door):
    r = door.act("request_call", verified(door), CALL)
    with pytest.raises(Refused):
        door.check(r["request_id"], stranger(door, agent="claude-scout"))


def test_unanswered_question_expires_and_a_late_yes_is_refused(door):
    c = verified(door)
    r = door.act("request_call", c, CALL)
    code = door.owner.read()[0]["code"]
    door.clock.t += 73 * 3600
    with pytest.raises(Refused):
        door.owner_answer(code, True)
    assert door.check(r["request_id"], c)["reason"] == "expired"
    assert door.act("request_call", c, CALL)["status"] == "waiting"  # and it can be asked again


def test_two_checks_at_once_deliver_a_yes_once(door):
    c = verified(door)
    r = door.act("request_call", c, CALL)
    door.owner_answer(door.owner.read()[0]["code"], True)
    stale = door.pending.get(r["request_id"])
    door.check(r["request_id"], c)
    door.pending.get = lambda _k: stale  # the second check read the record before the first one finished
    assert door.check(r["request_id"], c)["reason"] == "already_done"
    assert len(door.inbox.read()) == 1


def test_no_public_policy_closes_the_door(door, tmp_path):
    door.policies_dir = tmp_path / "none"
    assert door.act("leave_lead", stranger(door), dict(CALL, note="hi"))["status"] == "denied"


def test_full_disk_does_nothing(door, monkeypatch):
    def full(*_a, **_k):
        raise OSError(errno.ENOSPC, "full")
    monkeypatch.setattr(cc.JsonState, "_write", full)
    with pytest.raises(OSError):
        door.act("request_call", verified(door), CALL)
    assert door.owner.read() == [] and door.inbox.read() == []


@pytest.mark.parametrize("url", ["https://carol-agent.example:99999/x", "https://carol-agent.example:abc/x", "https://[bad/x"])
def test_malformed_agent_url_is_refused_without_raising(env, url):
    _web, _clock, carol, v = env
    h, body = signed(carol, url)
    assert check(v, h, body).rejected


def test_crash_inside_the_check_is_a_refusal(env):
    _web, _clock, carol, v = env
    v.nonces = None
    assert check(v, *signed(carol, CAROL)).rejected


def test_key_cache_is_bounded(env):
    v = env[3]
    for i in range(1500):
        v._directory("https://a%d.example/x" % i)
    assert len(v._cache) <= 1000


def test_owner_token_does_not_follow_a_redirect(tmp_path, monkeypatch):
    seen = []

    class Other(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.headers.get("authorization"))
            self.send_response(200); self.end_headers(); self.wfile.write(b"{}")

        def log_message(self, *a):
            pass

    other = http.server.HTTPServer(("127.0.0.1", 0), Other)

    class Door(Other):
        def do_GET(self):
            self.send_response(302)
            self.send_header("location", "http://127.0.0.1:%d/x" % other.server_port); self.end_headers()

    first = http.server.HTTPServer(("127.0.0.1", 0), Door)
    for s in (other, first):
        threading.Thread(target=s.serve_forever, daemon=True).start()
    tok = tmp_path / "t"; tok.write_text("x" * 40); tok.chmod(0o600)
    monkeypatch.setenv("AFD_TOKEN_FILE", str(tok))
    monkeypatch.setenv("AFD_DOOR_URL", "http://127.0.0.1:%d" % first.server_port)
    spec = importlib.util.spec_from_file_location("afd_owner", ROOT / "owner" / "afd_owner.py")
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    try:
        assert mod.call("GET", "/owner/receipts")[0] == 302
        assert seen == []
        tok.chmod(0o644)
        with pytest.raises(SystemExit):
            mod.token()
    finally:
        other.shutdown(); first.shutdown(); other.server_close(); first.server_close()


def test_worker_and_python_door_share_one_word_list():
    js = (Path(ROOT) / "worker/src/index.js").read_text().replace("\\/", "/")
    from agent_front_door import door as d
    for kind, rx in d.FLOOR_WORDS:
        assert rx.pattern in js, kind
    assert d._LINK.pattern in js
    assert json.loads((Path(ROOT) / "worker/src/door.config.json").read_text())["limits"]["owner_messages_per_day"] == 10
