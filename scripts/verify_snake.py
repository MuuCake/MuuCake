"""Validate both generated snk SVGs against the same default GitHub calendar.

The v3 generator uses the week array index and contribution weekday for
coordinates; its default SVG cells have a 16px pitch and a 2px inset.
Do not guess dates from the rightmost nonempty square.
"""
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request
from xml.etree import ElementTree as ET

from github_retry import read_json

SVG_NS = "{http://www.w3.org/2000/svg}"
QUERY = """query($login:String!) {
  user(login:$login) {
    contributionsCollection {
      contributionCalendar {
        weeks { contributionDays { date weekday contributionCount } }
      }
    }
  }
}"""
FILES = ("github-contribution-grid-snake.svg",
         "github-contribution-grid-snake-dark.svg")


def calendar_cells(weeks, day):
    cells = {}
    today = None
    for x, week in enumerate(weeks):
        for entry in week["contributionDays"]:
            coord = (2 + 16 * x, 2 + 16 * entry["weekday"])
            if coord in cells:
                raise ValueError("Duplicate calendar cell")
            cells[coord] = entry["contributionCount"]
            if entry["date"] == day:
                if today is not None:
                    raise ValueError("Duplicate target date")
                today = coord
    if today is None:
        raise ValueError("Target UTC day missing from GitHub calendar")
    return cells, today


def read_svg(source):
    root = ET.fromstring(source)
    if root.tag != SVG_NS + "svg":
        raise ValueError("Not an SVG document")
    style = "".join(el.text or "" for el in root.iter(SVG_NS + "style"))
    if not style or not any("Platane/snk" in (el.text or "")
                            for el in root.iter(SVG_NS + "desc")):
        raise ValueError("Unexpected snk SVG format")
    cells = {}
    for rect in root.iter(SVG_NS + "rect"):
        classes = rect.get("class", "").split()
        if not classes or classes[0] != "c":
            continue
        coord = (int(rect.attrib["x"]), int(rect.attrib["y"]))
        if coord in cells:
            raise ValueError("Duplicate SVG grid cell")
        if len(classes) == 1:
            cells[coord] = 0
        elif len(classes) == 2 and re.fullmatch(r"c[0-9a-z]+", classes[1]):
            pattern = r"\.c\." + re.escape(classes[1]) + r"\s*\{([^{}]+)\}"
            rules = re.findall(pattern, style)
            if len(rules) != 1:
                raise ValueError("Unknown SVG cell style")
            match = re.search(r"fill\s*:\s*var\(--c([1-4])\)", rules[0])
            if not match:
                raise ValueError("Unknown SVG cell color")
            cells[coord] = int(match.group(1))
        else:
            raise ValueError("Unknown SVG cell class")
    if not cells:
        raise ValueError("Empty SVG grid")
    return cells


def validate(weeks, day, sources):
    expected, target = calendar_cells(weeks, day)
    count = expected[target]
    for name, source in sources.items():
        actual = read_svg(source)
        if actual.keys() != expected.keys():
            raise ValueError(f"{name}: calendar layout changed or is incomplete")
        if (actual[target] > 0) != (count > 0):
            raise ValueError(f"{name}: today's grid cell does not match GitHub")
    return count


def utc_day():
    return datetime.now(timezone.utc).date().isoformat()


def main():
    day = os.environ["SNAKE_DAY"]
    if day != utc_day():
        raise ValueError("UTC date changed during generation")
    request = Request(
        "https://api.github.com/graphql",
        data=json.dumps({"query": QUERY, "variables": {
            "login": os.environ["GITHUB_REPOSITORY_OWNER"]}}).encode(),
        headers={"Authorization": "Bearer " + os.environ["GH_TOKEN"],
                 "Content-Type": "application/json",
                 "User-Agent": "MuuCake-Snake-Verification"},
    )
    answer = read_json(request)
    if answer.get("errors"):
        raise ValueError("GitHub returned GraphQL errors")
    weeks = answer["data"]["user"]["contributionsCollection"]["contributionCalendar"]["weeks"]
    sources = {name: (Path("dist") / name).read_text(encoding="utf-8")
               for name in FILES}
    count = validate(weeks, day, sources)
    if day != utc_day():
        raise ValueError("UTC date changed during verification")
    state = "SNAKE_VERIFIED" if count else "SNAKE_ZERO_COUNTED"
    text = f"### {state} — {day} UTC: GitHub reports {count}; both SVGs match."
    if not count:
        text += " Zero is not a failure; a later scheduled refresh may see newly indexed contributions."
    print(text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
            stream.write(text + "\n")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, ET.ParseError) as exc:
        print(f"::warning::Snake verification inconclusive: {exc}")
        sys.exit(1)
