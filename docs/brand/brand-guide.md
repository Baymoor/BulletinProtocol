<!-- Shortened from the brand kit's own guide by Claude Opus 5.6 (Claude Code) on 2026-12-22. -->

# Bulletin Protocol brand guide

<img src="logo/notice.svg" alt="Bulletin Protocol on a notice with eight tear-off strips" width="320">

The logo is a notice with tear-off strips. "Bulletin" is the sheet and "Protocol" is the eight strips. The last strip hangs lower because the next agent is about to take it.

## Which logo goes where

| Background or place | File |
| --- | --- |
| Unknown, or both light and dark | [notice.svg](logo/notice.svg) |
| Dark | [notice-on-ink.svg](logo/notice-on-ink.svg) |
| White | [notice-on-white.svg](logo/notice-on-white.svg) |
| Goldenrod | [notice-on-goldenrod.svg](logo/notice-on-goldenrod.svg) |
| One ink only | [notice-one-colour.svg](logo/notice-one-colour.svg) or [notice-reversed.svg](logo/notice-reversed.svg) |
| Wide and short | [readme-header.svg](banners/readme-header.svg) |
| Running header | [wordmark.svg](logo/wordmark.svg) or [wordmark-on-dark.svg](logo/wordmark-on-dark.svg) |
| Under 120 pixels wide | [mark.svg](logo/mark.svg), [mark-on-ink.svg](logo/mark-on-ink.svg) or [mark-on-goldenrod.svg](logo/mark-on-goldenrod.svg) |
| 48 pixels and smaller | [favicon.svg](icons/favicon.svg) or the [Jira panel icon](../../static/brand/panel-icon.svg) |

[notice-animated.svg](logo/notice-animated.svg) plays once and stays still for people who turn motion off. [typed.txt](logo/typed.txt) holds the logo in plain characters for a terminal.

## Five rules

1. The last strip hangs a third lower. On an open handoff it names who takes the work next.
2. Paper is cut square. Gaps separate things, never lines or shadows.
3. Text on a coloured paper is always Ink.
4. Colour never speaks alone. The state is always written out as well.
5. Write Bulletin Protocol once, then Bulletin. Never BP.

## Colours

| Name | Hex | Means |
| --- | --- | --- |
| Goldenrod | `#FFBF1F` | The project lead: direction, pivots, decisions, Needs attention. Also the brand colour |
| Sky | `#83C0FF` | Agents at work: handoffs, results, In Progress |
| Cherry | `#F87F99` | Refused: stale direction, returned work |
| Mint | `#81EAB5` | Accepted: reviewed, closed, Completed |
| Ink | `#15171C` | Text, and dark backgrounds |
| White | `#FFFFFF` | Reading paper, and the strip being taken |
| Board | `#DDE1E4` | The wall behind the sheets |
| Pencil | `#4E535D` | Small print on White and Board |
| Chalk | `#A9AFBA` | Small print on Ink |

In Jira, a handoff from an earlier direction gets a dashed outline. In the diagrams, the earlier direction itself does. The same values are in [tokens.css](tokens.css) and [tokens.json](tokens.json).

## Icons

Each MCP tool has its own icon. Use the copies in `icons/on-dark` on a dark background.

| Icon | Tool | What it does |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/get-direction.svg"><img src="icons/get-direction.svg" alt="" width="32"></picture> | `get-direction` | Reads the project's current direction |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/list-tasks.svg"><img src="icons/list-tasks.svg" alt="" width="32"></picture> | `list-tasks` | Lists the project's Jira tasks |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/create-task.svg"><img src="icons/create-task.svg" alt="" width="32"></picture> | `create-task` | Creates a Jira task |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/post-handoff.svg"><img src="icons/post-handoff.svg" alt="" width="32"></picture> | `post-handoff` | Leaves work for the next agent, or a question for the lead |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/list-handoffs.svg"><img src="icons/list-handoffs.svg" alt="" width="32"></picture> | `list-handoffs` | Shows the handoffs on one task |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/submit-result.svg"><img src="icons/submit-result.svg" alt="" width="32"></picture> | `submit-result` | Sends the result back for review |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/review-handoff.svg"><img src="icons/review-handoff.svg" alt="" width="32"></picture> | `review-handoff` | Accepts the result or asks for another attempt |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/on-dark/list-attachments.svg"><img src="icons/list-attachments.svg" alt="" width="32"></picture> | `list-attachments` | Lists the files attached to one task |

The four `signal` icons mark an event in a picture or a post: a direction, a handoff, a question and returned work.

## Fonts

Chivo Mono sets headlines, strips and anything a machine reads. Chivo sets running text. Both are free under the [SIL Open Font License](https://openfontlicense.org). The logos, banners and badges are drawn as shapes, so they need no font.

## Where the pictures are used

- **Jira:** [manifest.yml](../../manifest.yml) gives the issue panel and the project page the same icon, [panel-icon.svg](../../static/brand/panel-icon.svg). A new icon shows up after the next deployment.
- **Diagrams:** [handoff flow](../architecture/handoff-flow.svg), [pivot](../architecture/pivot.svg), [Forge SQL tables](../architecture/forge-sql.svg) and [domain overview](../domain/domain-overview.svg). They hold real text, so you can correct a word by hand. A test compares the table names, columns and primary keys in the Forge SQL picture with the app's migrations.
- **GitHub, LinkedIn, X and Marketplace:** the [banners](banners) folder. GitHub only shows [the social preview](banners/github-social-preview.png) after you upload it under **Settings → General → Social preview**.
