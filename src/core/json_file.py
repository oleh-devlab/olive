"""Writing a JSON file so that it is never left half written.

Every file the bot keeps its state in is rewritten whole on each change. Written
in place, a write cut short -- the process stopped, the disk full -- leaves the
file truncated, and a reader that takes an unreadable file for an empty one
then writes that emptiness back. So the new content goes into a file beside
the old one first, is flushed to the disk, and replaces the old one in one step
(`os.replace` is atomic on the same filesystem): what is on disk is always
either the old file or the new one, whole.

Free of `settings` and of anything Discord, like the rest of `core` that the
tests reach without a configuration.
"""

import contextlib
import json
import os
from pathlib import Path


def write_json(path: str | os.PathLike, data: object, **dump_options) -> None:
    """Replace `path` with `data` as JSON (`dump_options` go to `json.dump`).

    Raises what the write raised, with the old file as it was and nothing left
    beside it; whether that is worth more than a line in the log is the
    caller's to decide.
    """
    path = Path(path)
    temp = path.with_name(path.name + ".tmp")
    try:
        with open(temp, "w", encoding="utf-8") as f:
            json.dump(data, f, **dump_options)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.remove(temp)
        raise
