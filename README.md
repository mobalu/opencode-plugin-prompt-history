# prompt-history

TUI plugin: prompt history of the current session. Auto-discovered from
`~/.config/opencode/plugins/prompt-history/tui.tsx`.

## Sidebar widget

-   `History` title row, bold via `<b>` with `text.base` (same as the host `opencode.sidebar.context`
    title), then one row per user prompt: `N HH:MM text` (clock time always), newest first, inside
    its own scroll region. The hovered row is bright and gets `background.raised.high`; so is the
    selected row (see below) without a background change.
-   Prompts of a different day are split by a `── MM-DD ──` line, also above the first prompt when
    the session spans days. A single-day session renders no such line.
-   Rows are paged from `GET /api/session/{id}/message` (200 per page, `cursor.next`), merged with
    the TUI message cache so resumed sessions show the full history.
-   Bright row = selected row: the last prompt whose jump pinned. The newest row is bright until the
    first click, again once a newer prompt arrives, and again after a session switch (the stale
    messageID is no longer in the list).

## Mouse

| Target                       | Action                                                            |
| ---------------------------- | ----------------------------------------------------------------- |
| History title row            | Hover highlight + `full list` hint; click opens the panel          |
| Prompt row                   | Hover highlight; click scrolls the transcript there and marks the row bright |
| Wheel over list or panel     | Scroll                                                            |
| Panel edge drag              | Resize the panel                                                  |

Only the title opens the panel; prompt rows and the blank area of the scroll region no longer do.

Jump details:

-   No plugin API scrolls to a messageID, so the click walks `renderer.root` for the transcript row
    keyed by that messageID and scrolls its ancestor scrollbox with `scrollTop + row.y - viewport.y`.
-   A prompt near the tail additionally resizes the host slack box (`session-navigation-slack`) to
    `top + viewportHeight - (scrollHeight - slack)`; without that it cannot reach the viewport top.
-   Rows exist only while rendered. Missing row -> `session.messages_last_user` (host render-all
    pass: mounts every loaded row and the slack box); still missing -> `session.first` pages the
    older history, then the render-all pass runs again.
-   Every pass waits until the transcript scroll offset and height stop changing, and a jump counts
    as done only when the row sits at the viewport top twice in a row; otherwise the host's own
    scroll lands on top of ours.

The sidebar itself is a fixed 42 columns wide (`Ep` constant, no `cli.json` key); its content
spans screen columns `width-40 .. width-2`, so clicks there all land on the list.

## Panel

Bold `History` title, then every prompt of the session in full: `#N  HH:MM` followed by the
untruncated prompt text, with the same `── MM-DD ──` date lines between days.

| Key         | Action                          |
| ----------- | ------------------------------- |
| `f`         | Toggle full-screen presentation |
| `Escape`    | Close the panel                 |
| `Backspace` | Close the panel                 |

## Commands

-   `/prompts` or palette "Show prompt history": opens the same panel.

## Options (`cli.json`)

```json
{
    "plugins": [
        {
            "package": "prompt-history",
            "options": { "rows": 12, "maxChars": 20, "order": "newest" }
        }
    ]
}
```

-   `rows`: lines of the sidebar widget (title and date lines included); `0` disables the inner
    scroll region.
-   `maxChars`: sidebar row truncation ceiling.
-   `order`: `"newest"` (default) or `"oldest"`; applies to the sidebar and the panel.
