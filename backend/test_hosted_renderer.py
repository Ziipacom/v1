"""Guard the opt-in API export queue and API memory reserve."""
import asyncio
import threading
from types import SimpleNamespace

import pytest

import hosted_renderer as hosted


def test_shared_memory_reserves_api_space_without_counting_clean_pages(monkeypatch, tmp_path):
    monkeypatch.setattr(hosted, "CGROUP", tmp_path)
    limit = tmp_path / "memory.max"
    stats = tmp_path / "memory.stat"
    limit.write_text("max")
    stats.write_text(f"anon {440 * hosted.MiB}\nfile {200 * hosted.MiB}\n")
    command = hosted.bounded_command(["ffmpeg", "-version"], 1024)
    assert command[-3:] == ["--", "ffmpeg", "-version"]
    assert f"--fsize={1024 + hosted.MiB}" in command
    stats.write_text(f"anon {439 * hosted.MiB}\nshmem {hosted.MiB}\nkernel 1\n")
    with pytest.raises(RuntimeError, match="interactive requests"):
        hosted.check_headroom()
    limit.write_text(str(256 * hosted.MiB))
    stats.write_text(f"anon {185 * hosted.MiB}\n")
    with pytest.raises(RuntimeError, match="interactive requests"):
        hosted.check_headroom()


@pytest.mark.parametrize("enabled,hosted_mode", [(False, True), (True, False), (True, True)])
def test_export_queue_requires_both_switches_and_stops_on_shutdown(monkeypatch, enabled, hosted_mode):
    import app  # Load routes in the same order as the API entrypoint.
    import render_services

    wake = threading.Event()
    seen = []
    monkeypatch.setattr(render_services, "LOCAL_WAKE", wake)
    monkeypatch.setattr(render_services, "config", SimpleNamespace(enabled=enabled, hosted=hosted_mode))

    def supervise(stop, signal):
        if signal.wait(2):
            seen.append(stop.is_set())

    monkeypatch.setattr(hosted, "supervise", supervise)

    async def exercise():
        async with hosted.rendering():
            assert not wake.is_set()

    asyncio.run(exercise())
    assert seen == ([True] if enabled and hosted_mode else [])
