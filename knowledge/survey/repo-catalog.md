# Repository catalog

All 94 repositories covered by the survey, read through the GitHub API on 2026-11-28. Each is a fork of a public project held in the project's GitHub organization; the table links to the upstream project.

## How to read the table

- **Domain** is a grouping taken from each repository's description.
- **What it is** is the upstream description, shortened.
- **License** is what the repository declares at its root. `custom` means a license text that is not a standard one. `none found` means no license was detected, and without a license there is no right to copy or redistribute the code.
- **Fit** is the survey's score for how useful the repository is to hades-vault. `4` and `3` feed the plan (40 repositories, described in [useful repos](useful-repos.md)). `<3` means ideas at most. `off-scope` means the repository scored 0 to 2, is unrelated to the project and is not used.

The root license can differ from the license of an individual file. Before copying anything, read the license that applies to the path you copy and record it in `ORIGIN.json` (see [license and reuse](../policies/license-and-reuse.md)).

## By domain

| Domain                | Repos |
| --------------------- | ----- |
| Agents & orchestration | 6 |
| Agent skills          | 10 |
| MCP & tools           | 6 |
| LLM infra & cost      | 5 |
| Security & DevSecOps  | 9 |
| Dev tools             | 3 |
| Finance               | 4 |
| Trading               | 8 |
| Marketing & comms     | 5 |
| ML & research         | 11 |
| Learning              | 3 |
| Craft apps (Rust)     | 19 |
| Other                 | 5 |
| **Total**             | **94** |

## By license

| License    | Repos | Notes                                                       |
| ---------- | ----- | ----------------------------------------------------------- |
| Apache-2.0 | 45    | Permissive                                                  |
| MIT        | 29    | Permissive                                                  |
| AGPL-3.0   | 6     | Copyleft: reference or clean-room rebuild only              |
| GPL-3.0    | 5     | Copyleft: reference only, or an unmodified separate process |
| LGPL-2.1   | 1     | Copyleft: separate pinned process only                      |
| custom     | 4     | Not a standard license; read the text before any reuse      |
| none found | 4     | No right to copy; reference only                            |

## Catalog

| Domain | Repo | Upstream | What it is | License | Fit |
| --- | --- | --- | --- | --- | --- |
| Agents & orchestration | artemis | [google/artemis](https://github.com/google/artemis) | Natural-language Android automation for AI coding assistants | Apache-2.0 | <3 |
| Agents & orchestration | claudian | [YishenTu/claudian](https://github.com/YishenTu/claudian) | Obsidian plugin embedding Claude Code, Codex and other agents in a notes vault | MIT | 3 |
| Agents & orchestration | headcount | [cbrock84/headcount](https://github.com/cbrock84/headcount) | Agent organization modeled on a company: 15+ departments, 125+ installable skills | MIT | 4 |
| Agents & orchestration | opencode | [anomalyco/opencode](https://github.com/anomalyco/opencode) | Open-source terminal coding agent, multi-provider | MIT | 3 |
| Agents & orchestration | paperclip | [paperclipai/paperclip](https://github.com/paperclipai/paperclip) | Control plane for running AI agents as a company: org chart, goals, budgets, tasks | MIT | 3 |
| Agents & orchestration | superpowers | [obra/superpowers](https://github.com/obra/superpowers) | Skills framework and development methodology for coding agents | MIT | 4 |
| Agent skills | 100x-engineer-skill | [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill) | Skill that turns prompts into formally verified production code | MIT | 4 |
| Agent skills | craft-anything | [storytold/craft-anything](https://github.com/storytold/craft-anything) | Method for agents to understand any software and build their own version | Apache-2.0 | <3 |
| Agent skills | craft-skills | [storytold/craft-skills](https://github.com/storytold/craft-skills) | Shared skills corpus for the Craft apps (2 KB, nearly empty) | none found | <3 |
| Agent skills | img2threejs | [img2threejs/img2threejs](https://github.com/img2threejs/img2threejs) | Rebuilds an object from a reference image as procedural Three.js code | Apache-2.0 | 3 |
| Agent skills | rea | [morluto/rea](https://github.com/morluto/rea) | Agent toolkit to reverse engineer apps, down to native binaries | MIT | <3 |
| Agent skills | rea-video | [JuneYaooo/rea-video](https://github.com/JuneYaooo/rea-video) | Reverse-engineers a video shot by shot into a VIDEO.md breakdown | Apache-2.0 | <3 |
| Agent skills | rust-anything | [erkamyaman/rust-anything](https://github.com/erkamyaman/rust-anything) | Piece-by-piece rewrite to Rust, checked against the original at each step | Apache-2.0 | <3 |
| Agent skills | skills | [anthropics/skills](https://github.com/anthropics/skills) | Anthropic's public Agent Skills repository (SKILL.md format) | none found | 3 |
| Agent skills | skills-vx | [openclaw/skills](https://github.com/openclaw/skills) | Archive of every skill version published on ClawHub (OpenClaw) | MIT | 3 |
| Agent skills | teardown | [elvarofficial/teardown](https://github.com/elvarofficial/teardown) | Claude Code skill that turns a machine into a take-apart 3D simulator | MIT | <3 |
| MCP & tools | agent-toolkit-for-aws | [aws/agent-toolkit-for-aws](https://github.com/aws/agent-toolkit-for-aws) | AWS-supported MCP servers, skills and plugins | Apache-2.0 | 3 |
| MCP & tools | maxun | [getmaxun/maxun](https://github.com/getmaxun/maxun) | No-code web extraction: turn websites into structured APIs | AGPL-3.0 | <3 |
| MCP & tools | mcp-proxy-for-aws | [aws/mcp-proxy-for-aws](https://github.com/aws/mcp-proxy-for-aws) | Proxy connecting MCP clients to AWS-hosted MCP servers | Apache-2.0 | 3 |
| MCP & tools | mcp-servers | [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) | Reference Model Context Protocol servers | custom | 3 |
| MCP & tools | playwright-mcp | [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | MCP server for browser automation with Playwright | Apache-2.0 | 3 |
| MCP & tools | serena | [oraios/serena](https://github.com/oraios/serena) | MCP coding toolkit: semantic code retrieval and editing via language servers | custom | 3 |
| LLM infra & cost | billion-context | [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context) | Context-compression plugin for month-long agent sessions | custom | 3 |
| LLM infra & cost | ccusage | [ccusage/ccusage](https://github.com/ccusage/ccusage) | CLI that reports Claude Code token usage and cost | custom | 3 |
| LLM infra & cost | mistral-inference | [mistralai/mistral-inference](https://github.com/mistralai/mistral-inference) | Reference inference code for Mistral models | Apache-2.0 | <3 |
| LLM infra & cost | Switchyard | [NVIDIA-NeMo/Switchyard](https://github.com/NVIDIA-NeMo/Switchyard) | Routes LLM traffic across models and providers, OpenAI- and Anthropic-compatible | Apache-2.0 | 3 |
| LLM infra & cost | TokenEconomizer | [microsoft/TokenEconomizer](https://github.com/microsoft/TokenEconomizer) | Experience-driven cost control for coding agents | Apache-2.0 | 3 |
| Security & DevSecOps | ARTEX | [BaaRai/ARTEX](https://github.com/BaaRai/ARTEX) | Self-hosted autonomous AI penetration-testing system | AGPL-3.0 | 3 |
| Security & DevSecOps | bla | [qybaihe/bla](https://github.com/qybaihe/bla) | Defences that poison AI reverse-engineering agents | MIT | <3 |
| Security & DevSecOps | codex-security | [openai/codex-security](https://github.com/openai/codex-security) | CLI and SDK to find, validate and fix vulnerabilities | Apache-2.0 | 3 |
| Security & DevSecOps | gitleaks | [gitleaks/gitleaks](https://github.com/gitleaks/gitleaks) | Secret scanner for git history and files | MIT | 3 |
| Security & DevSecOps | semgrep | [semgrep/semgrep](https://github.com/semgrep/semgrep) | Pattern-based static analysis for many languages | LGPL-2.1 | <3 |
| Security & DevSecOps | skylos | [duriantaco/skylos](https://github.com/duriantaco/skylos) | Local PR scanner: dead code, security bugs, secrets, AI-code mistakes | Apache-2.0 | 3 |
| Security & DevSecOps | sniffnet | [GyulyVGC/sniffnet](https://github.com/GyulyVGC/sniffnet) | Desktop network traffic monitor | Apache-2.0 | <3 |
| Security & DevSecOps | trivy | [aquasecurity/trivy](https://github.com/aquasecurity/trivy) | Scanner for vulnerabilities, misconfigurations, secrets and SBOMs | Apache-2.0 | <3 |
| Security & DevSecOps | zaproxy | [zaproxy/zaproxy](https://github.com/zaproxy/zaproxy) | ZAP web application security scanner | Apache-2.0 | <3 |
| Dev tools | github-readme-stats | [anuraghazra/github-readme-stats](https://github.com/anuraghazra/github-readme-stats) | Dynamic GitHub stats cards for READMEs | MIT | <3 |
| Dev tools | hoppscotch | [hoppscotch/hoppscotch](https://github.com/hoppscotch/hoppscotch) | Open-source API client and testing platform (Postman alternative) | MIT | <3 |
| Dev tools | readme-typing-svg | [DenverCoder1/readme-typing-svg](https://github.com/DenverCoder1/readme-typing-svg) | Animated typing-text SVG for READMEs | MIT | <3 |
| Finance | FinceptTerminal | [Fincept-Corporation/FinceptTerminal](https://github.com/Fincept-Corporation/FinceptTerminal) | Finance terminal: market analytics, research and economic data | AGPL-3.0 | <3 |
| Finance | FinGPT | [AI4Finance-Foundation/FinGPT](https://github.com/AI4Finance-Foundation/FinGPT) | Open-source financial LLMs, datasets and fine-tuning recipes | MIT | <3 |
| Finance | sure | [we-promise/sure](https://github.com/we-promise/sure) | Self-hosted personal finance app | AGPL-3.0 | 3 |
| Finance | worldmonitor | [koala73/worldmonitor](https://github.com/koala73/worldmonitor) | Real-time news, geopolitical and infrastructure intelligence dashboard | AGPL-3.0 | <3 |
| Trading | ai-trading-agent-gemini | [danilobatson/ai-trading-agent-gemini](https://github.com/danilobatson/ai-trading-agent-gemini) | Social-sentiment trading signals with LunarCrush and Gemini | none found | <3 |
| Trading | calibrain-harness | [zadescoxp/calibrain-harness](https://github.com/zadescoxp/calibrain-harness) | Forward-testing harness for crypto perpetuals with fast classifiers | MIT | 3 |
| Trading | day-trader-skill | [Jakeschincariol/day-trader-skill](https://github.com/Jakeschincariol/day-trader-skill) | 11 Claude skills for day trading: chart scans, news, entries and exits, replay | MIT | 3 |
| Trading | FinRL | [AI4Finance-Foundation/FinRL](https://github.com/AI4Finance-Foundation/FinRL) | Deep reinforcement learning library for trading | MIT | 3 |
| Trading | hikyuu | [fasiondog/hikyuu](https://github.com/fasiondog/hikyuu) | High-performance C++/Python quant framework for backtesting | Apache-2.0 | <3 |
| Trading | Kronos | [shiyu-coder/Kronos](https://github.com/shiyu-coder/Kronos) | Foundation model for financial candlestick (K-line) data | MIT | 3 |
| Trading | stock-market-signal-automation | [cporter202/stock-market-signal-automation](https://github.com/cporter202/stock-market-signal-automation) | Swing-trade signal webhooks, dashboards, alerts and agent examples | MIT | <3 |
| Trading | TradingAgents | [TauricResearch/TradingAgents](https://github.com/TauricResearch/TradingAgents) | Multi-agent LLM trading firm: analysts, researchers, trader, risk team | Apache-2.0 | 4 |
| Marketing & comms | BillionMail | [Billionmail/BillionMail](https://github.com/Billionmail/BillionMail) | Self-hosted mail server, newsletters and email marketing | AGPL-3.0 | <3 |
| Marketing & comms | deepgram-go-sdk | [deepgram/deepgram-go-sdk](https://github.com/deepgram/deepgram-go-sdk) | Deepgram speech-to-text and voice SDK (Go) | MIT | <3 |
| Marketing & comms | deepgram-js-sdk | [deepgram/deepgram-js-sdk](https://github.com/deepgram/deepgram-js-sdk) | Deepgram speech-to-text and voice SDK (JavaScript) | MIT | <3 |
| Marketing & comms | deepgram-python-sdk | [deepgram/deepgram-python-sdk](https://github.com/deepgram/deepgram-python-sdk) | Deepgram speech-to-text and voice SDK (Python) | MIT | <3 |
| Marketing & comms | deepgram-rust-sdk | [deepgram/deepgram-rust-sdk](https://github.com/deepgram/deepgram-rust-sdk) | Deepgram speech-to-text and voice SDK (Rust, community) | MIT | <3 |
| ML & research | cosmopedia | [huggingface/cosmopedia](https://github.com/huggingface/cosmopedia) | Pipeline for generating synthetic textbook-style training data | Apache-2.0 | <3 |
| ML & research | minimind | [jingyaogong/minimind](https://github.com/jingyaogong/minimind) | Train a 64M-parameter LLM from scratch in about two hours | Apache-2.0 | <3 |
| ML & research | minimind-o | [jingyaogong/minimind-o](https://github.com/jingyaogong/minimind-o) | 0.1B omni model (listen, speak, see) trained from scratch | Apache-2.0 | <3 |
| ML & research | minimind-v | [jingyaogong/minimind-v](https://github.com/jingyaogong/minimind-v) | Train a 65M-parameter vision-language model from scratch | Apache-2.0 | <3 |
| ML & research | opencv | [opencv/opencv](https://github.com/opencv/opencv) | OpenCV computer vision library | Apache-2.0 | <3 |
| ML & research | opencv_zoo | [opencv/opencv_zoo](https://github.com/opencv/opencv_zoo) | Pretrained model zoo and benchmarks for OpenCV DNN | Apache-2.0 | <3 |
| ML & research | PaddleOCR | [PaddlePaddle/PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) | OCR and document parsing into structured data, 100+ languages | Apache-2.0 | 3 |
| ML & research | Pearl | [facebookresearch/Pearl](https://github.com/facebookresearch/Pearl) | Meta's production reinforcement-learning agent library | MIT | <3 |
| ML & research | smollm | [huggingface/smollm](https://github.com/huggingface/smollm) | SmolLM and SmolVLM small models: training and tools | Apache-2.0 | <3 |
| ML & research | stable-baselines3 | [DLR-RM/stable-baselines3](https://github.com/DLR-RM/stable-baselines3) | Reliable PyTorch reinforcement-learning algorithms | MIT | <3 |
| ML & research | trlx | [CarperAI/trlx](https://github.com/CarperAI/trlx) | Distributed RLHF training for language models | MIT | <3 |
| Learning | ai-engineering-from-scratch | [rohitg00/ai-engineering-from-scratch](https://github.com/rohitg00/ai-engineering-from-scratch) | Course for learning, building and shipping AI engineering | MIT | 3 |
| Learning | ai-engineering-hub | [patchy631/ai-engineering-hub](https://github.com/patchy631/ai-engineering-hub) | Tutorials and example apps for LLMs, RAG and agents | MIT | <3 |
| Learning | moodle | [moodle/moodle](https://github.com/moodle/moodle) | Open-source learning management system | GPL-3.0 | off-scope |
| Craft apps (Rust) | anicraft | [storytold/anicraft](https://github.com/storytold/anicraft) | 2D animation editor | Apache-2.0 | <3 |
| Craft apps (Rust) | artcraft | [storytold/artcraft](https://github.com/storytold/artcraft) | Crafting engine for artists, designers and filmmakers; hub of the Craft suite | Apache-2.0 | <3 |
| Craft apps (Rust) | autocraft | [storytold/autocraft](https://github.com/storytold/autocraft) | Craft app with no published description | Apache-2.0 | 4 |
| Craft apps (Rust) | cadcraft | [storytold/cadcraft](https://github.com/storytold/cadcraft) | AutoCAD-style CAD and drafting | Apache-2.0 | <3 |
| Craft apps (Rust) | craft-libs | [storytold/craft-libs](https://github.com/storytold/craft-libs) | Shared Rust libraries for the Craft apps | Apache-2.0 | 3 |
| Craft apps (Rust) | deckcraft | [storytold/deckcraft](https://github.com/storytold/deckcraft) | Clean-room PowerPoint-style presentations | Apache-2.0 | 3 |
| Craft apps (Rust) | designcraft | [storytold/designcraft](https://github.com/storytold/designcraft) | Page layout design editor | Apache-2.0 | <3 |
| Craft apps (Rust) | effectcraft | [storytold/effectcraft](https://github.com/storytold/effectcraft) | Motion graphics and compositing | Apache-2.0 | 3 |
| Craft apps (Rust) | figcraft | [storytold/figcraft](https://github.com/storytold/figcraft) | Interface design and prototyping | Apache-2.0 | <3 |
| Craft apps (Rust) | filmcraft | [storytold/filmcraft](https://github.com/storytold/filmcraft) | Non-linear video editor | Apache-2.0 | 3 |
| Craft apps (Rust) | gridcraft | [storytold/gridcraft](https://github.com/storytold/gridcraft) | Clean-room Excel-style spreadsheet | Apache-2.0 | 3 |
| Craft apps (Rust) | lightcraft | [storytold/lightcraft](https://github.com/storytold/lightcraft) | Non-destructive photo editor | Apache-2.0 | <3 |
| Craft apps (Rust) | materialcraft | [storytold/materialcraft](https://github.com/storytold/materialcraft) | Node-based material designer | Apache-2.0 | <3 |
| Craft apps (Rust) | pdfcraft | [storytold/pdfcraft](https://github.com/storytold/pdfcraft) | PDF reader and editor | Apache-2.0 | 4 |
| Craft apps (Rust) | photocraft | [storytold/photocraft](https://github.com/storytold/photocraft) | Photo editor | Apache-2.0 | 3 |
| Craft apps (Rust) | soundcraft | [storytold/soundcraft](https://github.com/storytold/soundcraft) | Digital audio workstation | Apache-2.0 | <3 |
| Craft apps (Rust) | texturecraft | [storytold/texturecraft](https://github.com/storytold/texturecraft) | 3D texture painting | Apache-2.0 | <3 |
| Craft apps (Rust) | vectorcraft | [storytold/vectorcraft](https://github.com/storytold/vectorcraft) | Vector art tool | Apache-2.0 | 3 |
| Craft apps (Rust) | wordcraft | [storytold/wordcraft](https://github.com/storytold/wordcraft) | Clean-room Word-style word processor | Apache-2.0 | 3 |
| Other | ANR | [apex-compute/ANR](https://github.com/apex-compute/ANR) | Apex Neural Rendering; no description | none found | off-scope |
| Other | clearcam | [roryclear/clearcam](https://github.com/roryclear/clearcam) | Adds object detection, tracking and alerts to security cameras | GPL-3.0 | off-scope |
| Other | OptiScaler | [optiscaler/OptiScaler](https://github.com/optiscaler/OptiScaler) | Swaps GPU upscaling and frame generation in PC games | GPL-3.0 | off-scope |
| Other | StradaOS | [lordnordic-debug/StradaOS](https://github.com/lordnordic-debug/StradaOS) | Custom Android system for car head units | GPL-3.0 | off-scope |
| Other | Veyra-NRVideo | [Likely7/Veyra-NRVideo](https://github.com/Likely7/Veyra-NRVideo) | Windows video enhancer; off-scope and not used | GPL-3.0 | off-scope |

## Notes

- **Off-scope repositories.** OptiScaler, StradaOS, clearcam, moodle, ANR and Veyra-NRVideo scored 0 to 2. They are unrelated to the project, they are not used, and nothing is taken from them.
- **Community skills.** The survey recorded that the root license of skills-vx (MIT) does not cover its 61,332 individual skills, most of which declare no license of their own, and that its README acknowledges malicious entries. It is a test corpus for the skill scanner and a source for a curated catalogue. It is never bulk-installed. See [reuse strategy](reuse-strategy.md#rules-the-build-follows).
- **Copyleft repositories.** The 12 copyleft repositories are never vendored. Some run as unmodified, pinned, separate processes; the rest are reference only or rebuilt clean-room. See [license and reuse](../policies/license-and-reuse.md).
- **Craft apps.** The 19 Craft (Rust) repositories all come from one GitHub owner. A handful are useful as headless tools or as sources of small libraries; the rest are listed for completeness.
