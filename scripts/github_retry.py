"""Bounded retries for read-only GitHub REST/GraphQL requests."""
import json
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

MAX_RETRIES = 3
BACKOFF = (2, 4, 8)


def read_json(request, *, opener=urlopen, sleep=time.sleep):
    for attempt in range(MAX_RETRIES + 1):
        try:
            with opener(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as exc:
            headers = exc.headers or {}
            retry_after = headers.get("Retry-After")
            transient = exc.code in (408, 429, 500, 502, 503, 504)
            transient |= exc.code == 403 and retry_after is not None
            if not transient or attempt == MAX_RETRIES:
                raise
            delay = BACKOFF[attempt]
            if retry_after is not None:
                try:
                    delay = max(delay, int(retry_after))
                except ValueError:
                    # Unknown server wait: defer to the next scheduled run.
                    raise exc
                if delay > 60:
                    raise
            elif exc.code == 429:
                delay = 60
            print(f"GitHub HTTP {exc.code}; retry {attempt + 1}/{MAX_RETRIES} in {delay}s", flush=True)
            sleep(delay)
        except (URLError, TimeoutError, ConnectionError) as exc:
            if attempt == MAX_RETRIES:
                raise
            delay = BACKOFF[attempt]
            print(f"GitHub connection error ({type(exc).__name__}); retry {attempt + 1}/{MAX_RETRIES} in {delay}s", flush=True)
            sleep(delay)
