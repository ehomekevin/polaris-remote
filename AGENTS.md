<!-- aoci:begin -->
## AOCI 仓库认知

AOCI 为本仓库维护一个稳定、可版本化、可增量更新的仓库级认知层，供模型跨任务复用对系统的理解。

`aoci.txt` 是面向模型的结构化认知索引。它以每个受管理文件、数据库表或其他受管理对象一条独立 Entry 的方式，用符号标签与 F/R/A/S 语义表达对象的核心职责、重要关系、对外契约，以及理解或修改系统时必须知道的非显然约束和设计决策。

Header、目录段和全部 Entry 共同组成完整仓库索引，可以覆盖前端、后端、配置、数据库结构及其他受管理内容。受管理内容发生变化时，通常只需维护受影响的认知条目，不需要重新生成整个索引。

AOCI 提供系统架构、对象职责、重要关系、对外契约和关键约束的高密度视图。

### 工作原理

AOCI 采用“模型生成、模型读取”的认知闭环。

Header、Entry 和 Curation 语义的创作只按当前机器签发的 Plan 与实时 Guide 执行；由 Host 模型基于当前绑定证据独立完成。

Entry 的语义必须来自模型对真实证据的理解。不得仅依据路径、文件名、扩展名、AST、符号列表、依赖扫描、正则、固定模板或规则引擎推导、预填、拼接或改写索引语义。

对 Fresh Bootstrap，只按当前机器签发的 Plan 和实时 Guide 执行。当它们要求创作时，Host 模型创作 Root、Meta、Tag 和 F/R/A/S，提供 authoring-run 声明，并把它绑定到 Plan、Evidence 与完整 Candidate。不得要求 AOCI 填写 `origin=host_model`、制造 Receipt 或把程序生成的 Framework 当作语义。本文件不自行重建 Onboarding 流程。内部批次不是用户决策；只有遇到既有批准边界或真实的安全、漂移、CAS、Recovery 条件才停止。

### 最小使用入口

- `aoci_rules`：取得当前AOCI版本的会话运行合同。
- `aoci_overview`：建立或恢复本仓库的完整认知。
- `aoci_maintain`：受管理对象达到最终稳定状态后检查认知是否需要维护。
- `aoci_update_entry`：提交与当前证据和源码摘要绑定的完整语义更新批次。
- `aoci_report`：仅当当前布局和工具状态支持时，在证据不足、无法可靠生成语义时登记待办，不猜写。

其他MCP工具、CLI命令、参数和专项流程，以当前工具说明、Guide和 `--help` 返回内容为准，不在本文件中重复完整手册。

本区块只规定仓库接入、认知使用和收尾原则。`aoci_rules` 承载当前会话合同，Guide实时输出承载当前Plan的执行顺序与停点，工具Schema、Spec和Validator承载机器结构与判据；Prompt、Description、README和静态文档不能覆盖这些机器事实。

### 建立、生成和恢复认知

1. 每个新的 Agent Run 开始时，应先判断：

   - 本仓库是否已经存在可用的完整AOCI索引；
   - 当前上下文中是否已有与本仓库根、当前索引版本和当前AOCI服务相匹配，并且模型仍可可靠使用的完整仓库认知。

2. 仓库已经存在可用的完整索引，但当前Run没有可靠完整认知时，先调用 `aoci_rules`，再调用 `aoci_overview`。

   完整认知仍可靠时直接复用。局部不确定本身不要求机械重读系统全貌。可靠认知建立后，默认以它作为仓库级系统上下文，只读取当前任务直接需要的源码、测试、配置与契约，只有某个缺失的具体事实可能改变回答或验证结论时才扩大证据范围；AOCI不能替代修改对象与验证行为所需的直接源码证据。

   本Run从已知Host上下文压缩恢复时（包括宿主注入的压缩摘要），必须把此前模型认知视为不可靠。压缩handoff不得保留或摘要正式Whole-Index，也不得保留或摘要任何Overview Header、Entry、Chunk、Challenge或Attestation正文；只能保留安全续接所需的receipt身份、未完成write或Recovery状态，以及立即重载指令。复制进handoff的Whole-Index语义或receipt不能证明恢复后模型的当前认知可靠。若当前上下文已无法可靠保留运行合同，先调用 `aoci_rules`。继续业务任务前，使用 `refresh_reasons=["context_compaction"]` 和新的 `refresh_event_id` 调用普通完整Whole-Index `aoci_overview`（不设置 `check_only` 或设为false）；不得使用 `check_only` 或认知probe。原样跟随每个 `next_cursor` 直到 `completed=true`，确认交付，并且只基于新交付正文提交一次Attestation。完成这次新的完整传输后，即使Attestation为partial或fail也消费该generation，并按既有合同继续source-bound任务，不再自动调用第二次Overview。若该请求返回 `delivery_mode=capacity_stop`，说明Whole-Index装不进本Host的上下文：不得重试或调小 `chunk_tokens`；该停止消费本generation，任务按source-bound继续，且不作无保留的完整系统认知声明。

   AOCI可以针对 `context_compaction`、项目 `cognition_refresh_threshold` 下的机器 `semantic_threshold` 或主要 `phase_transition` 提供checkpoint与认知状态事实。只需要这些紧凑事实时使用 `check_only=true`；这些事实只向Agent提供建议，不替模型决定是否需要系统全貌。

   Agent显式调用普通 `aoci_overview`（未设置 `check_only` 或为false）时，只要能形成一致的CognitionSet，AOCI必须完整交付请求scope。不得因为已有receipt、阈值未达到或没有待处理刷新原因而抑制正文；唯一例外是待处理压缩刷新的上述容量停止。正式认知Dirty或Stale时仍交付正文，但必须标记不可靠。存在未决恢复或无法形成一致snapshot时失败关闭，不返回混合正文。

   普通Overview返回 `continuation_required=true` 时，必须原样提交 `next_cursor` 并自动继续到 `completed=true`。不得询问用户、开始业务任务或给出阶段性系统结论。每块单独一次工具调用；不得在一个脚本里连取多块或合并其输出。缺块、重复、乱序、cursor失败、Index变化或`chunk_tokens`变化时停止本次认知链。Attestation完成前不得用Memory、源码、Spec、`aoci.txt`、历史会话、scope、search或Entry读取修补或补充Whole-Index认知。Challenge ordinal是正式Entry序列中的1-based位置；Header内容、注释、空行、Section/Overview/Chunk Marker、Receipt与Metadata均不计数，Chunk Receipt ordinal使用同一序列。Attestation必须原样回绑本次Challenge发布的当前`index_sha256`、`entry_sequence_sha256`与`entry_count`；旧Index、旧Entry序列、旧数量或旧Attestation均无效。完整链结束后只正式提交一次既有模型认知Attestation；同一响应只允许一次不改变语义答案的JSON Schema或字段格式修正。对象、Tag或F不匹配即失败且认知吸收不确定，不得语义重试或旁路补答。首次认知失败时还不得执行Root/Meta、Migration、全局布局或其他未重新绑定的系统级决策。上下文压缩刷新若传输完整、认知身份不变、治理对齐且没有Recovery或第三方冲突，即使Attestation为partial或fail也消耗该refresh generation，并继续原任务，不再自动重读Overview。`system_mastery_percent`只自评系统框架——架构、职责、强关系、稳定外部契约以及高熵安全和维护约束——不表示完整实现或运行实况知识；机器索引覆盖率必须分开。默认只向用户输出由本次真实覆盖率、Challenge、块数、Token和掌握度生成的规定成功或失败一句话。Host截断某一块时，用同一cursor重取一次并核对 `chunk_sha256`，服务端返回完全相同的字节。仍被截断才停止，提示用户把 `overview_delivery.chunk_tokens` 设置为更小的合法值后重新开始，不得自动修改。

   加法认知等级必须与严格证明字段分开解释。`delivery_verified`表示已加载Index且Host交付已确认，但完整认知验证仍未完成；应表达为“已加载且交付已验证”，不得描述为“没有认知”或“没有理解系统”。`cognition_verified`要求Attestation通过（Challenge至少80%的ordinal完全正确且对象身份至多失手一处），`cognition_governed`还要求治理对齐。通用完整读取失败句只用于真实交付故障。

   当Overview响应包含可选`cognition-state/v2`投影时，必须分别解释各维度。其Level止于`model_cognition_usable`；`strict_attestation_verified`、`governance_aligned`与`current_system_cognition_reliable`都是独立状态，绝不参与该Level。ordinal、对象身份、Tag或核心F不匹配可以导致严格Attestation失败，而模型认知仍然可用；不得仅凭这种不匹配就宣称模型没有理解系统。只有`current_system_cognition_reliable=true`允许无保留地声称当前完整系统认知可靠。投影缺失时继续使用上述Legacy解释。

   普通的只读审计、分析、检查、不修改代码或不提交、不push，不自动等于严格零写入，也不改变上述认知有效性判断。Codex Memory和历史Skill只能辅助恢复经验、用户偏好与调查方向，不能替代与当前仓库根、索引摘要、AOCI服务身份和认知范围匹配的当前认知收据；项目AGENTS和当前AOCI身份在AOCI状态上优先于历史Memory。

   只有用户明确禁止Ledger、元数据、`.aoci`运行资产及任何文件写入时，才按严格零写入处理。若必要的认知建立与该边界冲突，必须报告冲突并请求用户裁决或建议使用隔离副本，不得静默以Memory替代当前仓库认知。

3. 仓库没有可用的完整索引，或当前只有最小骨架、Header不完整、Entries未完成、必要Curation尚未裁决时，如果需要建立正式完整AOCI索引，先取得 `aoci_rules`，然后进入当前AOCI Guide。由Guide依据仓库真实状态决定下一阶段并完成必要安全步骤。

   `aoci_maintain` 不替代索引建立流程。

   不在本文件中自行重建或硬编码完整索引生成状态机。

4. 在长程任务中，模型负责保留当前认知收据并正确使用刷新门禁：

   - Host报告上下文压缩或模型已知系统全貌丢失时，执行上述强制 `context_compaction` 重载规则；AOCI不能自行推断Host事件；
   - 进入真正的主要阶段时声明 `phase_transition`，不得把函数、测试运行或小步骤当作阶段；
   - 在有用的稳定检查点通过 `check_only=true` 取得机器语义计数；
   - 除已知压缩的强制重载外，由Agent判断当前任务是否需要再次显式获取指定scope或完整Overview；
   - 在维护和对齐完成前，保留AOCI报告的Dirty或Stale可靠性状态。

### 任务收尾与认知维护

5. 纯只读问答、分析、版本核验，或没有产生受AOCI管理对象变化的任务，不需要调用维护工具。当前AOCI版本是任意`aoci_overview` check_only或`aoci_maintain`响应里的`cognition_receipt.mcp_service_version`；二进制路径是项目`.mcp.json`里的`command`，CLI不必在PATH上。

6. 发生受AOCI管理对象变化时，待其达到本次任务的最终稳定状态后，只调用一次 `aoci_maintain`。不要在每次中间修改后逐文件维护。

7. 若维护结果返回真实语义候选，Host 模型必须基于每个候选绑定的对象和必要证据，独立创作完整标签与F/R/A/S更新。通过 `aoci_update_entry` 一次提交当前机器签发批次的完整候选集合，同时原样保留每项 `source_sha256`、`candidate_id` 与对应domain批次身份。`max_entries`只限制单次请求和原子事务，不限制logical plan、Whole-Index或Managed Scope。`remaining`非零时，在当前批次成功Apply后重新调用Maintain并从新preimage继续；绝不能为满足transport上限缩减Index覆盖或自行截取返回批次。

   没有足够证据且当前布局支持 `aoci_report` 时，使用它而不猜测、套用模板或为消除待办而生成缺乏证据的认知。

8. 必须遵守工具返回的结构化状态和安全边界：

   - `repair_required`：只修复明确命中的候选，再重新提交当前机器签发的完整批次；
   - `stopped`：结束当前写入尝试并检查 `failed_step`、错误、正式写入证据与Recovery。auto模式下，已证明零写入则记录closure并重新Plan；完整Intent和可证明postimage则Resume；策略要求Rollback且preimage可证明则精确恢复后重新Plan。只有证据不足、第三方正式字节冲突、需要审批或外部动作，或命中其他真实安全边界时，才停止整个用户任务；
   - 冲突、审批、人工裁决、权限和安全信号不得忽略；
   - 已经对齐后不得重复维护或重复写入；`refresh_ready_for_overview` 是checkpoint事实，由Agent决定是否为下一阶段请求普通完整Overview。

   维护完成后如果又修改了任何受管理对象，之前的维护结果失效，应在新的最终稳定状态重新完成收尾。

9. 用户只限制业务文件范围，但没有明确禁止仓库托管资产时，AOCI托管资产可以在收尾阶段为保持认知一致而更新，并应在审计和提交中与业务文件区分。

   用户明确禁止修改 `aoci.txt`、`.aoci`、元数据或任何额外文件时，以用户限制为准，不得写入，并如实报告剩余不一致。

### 专项流程

初始化、完整索引生成、Header生成、Entries生成、数据库结构索引、Curation、人工评审和故障恢复，只按当前AOCI Guide或工具在对应阶段返回的指令、命令和安全停点执行。

不预加载、不猜测，也不自行重建这些专项流程。平台调用方式、请求格式、批次上限、审批规则、索引格式细节和恢复步骤由对应Guide、工具说明、模型Prompt和CLI帮助按需提供。
<!-- aoci:end -->

## 共用测试资源

这台 Mac 上有多条工作线并行开发。9446 端口和虚拟显示器是独占资源，同一时间只有一条工作线可以启动会占用它们的应用实例，由项目负责人「资深开发」（Orca 里的 bot）统一排期。

1. 启动前先检查 9446 是否已被占用：

   ```sh
   lsof -nP -iTCP:9446 -sTCP:LISTEN
   ```

   有输出即已被占用：不要启动，也不要结束别人的进程。向主人或「资深开发」说明需要测试资源，等待排期。

2. 测试结束后立即退出自己启动的实例，包括它带起的 media engine、input helper 和虚拟显示器，不要留到会话结束之后。

3. 工作线里启动的调试脚本和后台进程（如带 `tail -F`、轮询循环或子进程的 `shot.sh` 等脚本）必须随会话/脚本结束而退出，禁止留下无人看管的常驻进程：

   - Shell 脚本必须用 `trap` 只回收本脚本自己启动的子进程，并在清理后 `wait`；禁止使用 `kill 0` 等向当前共享进程组发信号的写法（非交互 shell 常与启动器或同批任务共享进程组，会误杀同组其他进程并向脚本自身发信号），并对长时间等待/跟踪命令加显式上限（如 `timeout` 或行数/秒数上限）。兼容 macOS 自带 bash 3.2 的 PID 登记与回收示例：

     ```bash
     pids=()

     prune_pids() {
       local active pid
       local -a kept
       jobs >/dev/null 2>&1 || true
       active=" $(jobs -pr 2>/dev/null | tr '\n' ' ') "
       kept=()
       if [ "${#pids[@]}" -gt 0 ]; then
         for pid in "${pids[@]}"; do
           case "$active" in
             *" $pid "*) kept+=("$pid") ;;
             *) wait "$pid" 2>/dev/null || true ;;
           esac
         done
       fi
       if [ "${#kept[@]}" -gt 0 ]; then
         pids=("${kept[@]}")
       else
         pids=()
       fi
     }

     cleanup() {
       local rc=$? i pid
       trap - EXIT INT TERM
       prune_pids
       if [ "${#pids[@]}" -gt 0 ]; then
         kill -TERM "${pids[@]}" 2>/dev/null || true
         for i in 1 2 3 4 5 6 7 8 9 10; do
           prune_pids
           [ "${#pids[@]}" -eq 0 ] && break
           sleep 0.2
         done
         prune_pids
         if [ "${#pids[@]}" -gt 0 ]; then
           kill -KILL "${pids[@]}" 2>/dev/null || true
           for pid in "${pids[@]}"; do
             wait "$pid" 2>/dev/null || true
           done
         fi
       fi
       pids=()
       return "$rc"
     }
     trap cleanup EXIT
     trap 'cleanup || true; exit 130' INT
     trap 'cleanup || true; exit 143' TERM

     # 启动后台子进程后立即登记 PID（按需替换为实际命令）；
     # 子任务结束后可随时调用 prune_pids 及时移除已退出 PID，避免误发信号给复用 PID
     tail -n 50 -F /path/to/log &
     pids+=("$!")
     ```

     若子任务会继续派生孙进程而需按进程组回收，必须先为子任务建立并核实独立进程组（如在 bash 中启用 `set -m` 启动，或在提供 `setsid` 的环境用 `setsid` 启动，并用 `ps -o pgid= -p "$child_pid"` 核对子进程组号与当前脚本组号不同），清理时仅向该独立进程组先发 `TERM`、有限宽限期后对仍存活的再发 `KILL`（如 `kill -TERM -- "-$child_pgid" 2>/dev/null || true`）并 `wait`。
   - Node / Python 测试脚本必须监听 `SIGINT` / `SIGTERM` 并在 `finally` 中关闭子进程、监听端口和临时目录。

4. 虚拟显示器测试按「开测前记录基线、结束后逐项对照」执行（以下命令均为只读检查，不得改为会修改系统的命令）：

   - **开测前**记录基线（9446 端口如有输出立即停止，不得启动或结束他人进程）：

     ```sh
     # 1) 检查并记录 9446 端口监听者（有输出即已被占用，立即停止）
     lsof -nP -iTCP:9446 -sTCP:LISTEN

     # 2) 记录当前显示器状态基线
     system_profiler SPDisplaysDataType

     # 3) 记录 ColorSync 显示器配置基线文件数
     ls /Library/ColorSync/Profiles/Displays/ | wc -l
     ```

     启动本工作线的应用实例、media engine、input helper 和调试脚本时，同步记下自己启动的 PID，作为结束后核对与回收的依据。

   - **结束后**逐项与开测前基线对照，确认无残留：

     ```sh
     # 1) 对照 9446 端口监听者，确认已释放且与开测前一致
     lsof -nP -iTCP:9446 -sTCP:LISTEN

     # 2) 按开测时记下的 PID（逗号分隔，例如 test_pids="1234,5678"）逐一确认自己启动的实例与子进程均已退出
     ps -p "${test_pids:?fill in comma-separated PIDs for this test}" -o pid,ppid,user,stat,command

     # 3) 全机进程名搜索只用于定位排查（结果会包含其他工作线和常驻 terminal-host，严禁盲杀）
     ps -Ao pid,ppid,user,command | grep -iE 'easyremote|polaris|media-engine|input-helper|shot\.sh' | grep -v grep

     # 4) 对照显示器状态，确认虚拟显示器已消失、物理主屏已恢复且未残留镜像
     system_profiler SPDisplaysDataType

     # 5) 对照 ColorSync .icc 文件数是否相对开测前增长，并检查 ColorSync 进程 CPU；
     #    单次 CPU 偏高不能直接判定为空转，需间隔几秒（如 5 秒）复采一次再判断
     ls /Library/ColorSync/Profiles/Displays/ | wc -l
     ps -Ao pid,user,pcpu,time,comm | grep -i colorsync
     sleep 5
     ps -Ao pid,user,pcpu,time,comm | grep -i colorsync
     ```

   只回收确认属于自己启动的实例、子进程与虚拟屏，清理干净后再结束会话；进程名搜索只用于定位，归属不明的进程一律交负责人（「资深开发」）或主人确认，不要自己结束；任何情况下均禁止结束系统进程和 `root` 进程。如复采确认 `colorsyncd` / `colorsync.useragent` 持续高 CPU 空转，或对照发现 `/Library/ColorSync/Profiles/Displays/` 文件数异常增长，立即停止继续创建虚拟屏并上报，不要擅自删除 `/Library/ColorSync` 等系统目录文件。

5. 不需要真实端口和虚拟显示器的验证（单元测试、合约测试、类型检查、构建）不受上述限制。

6. Windows 线在独立的 Windows 测试机上测试，不占用这台 Mac 的资源。

## 工作线合并流程

以 GitHub 上的 main 为准。任何会话都不直接往本地 main 提交或合并，本地 main 只从 origin 拉取。

1. 一块功能一个 PR，PR 要小，一个 PR 只做一件事（跨工作包必须拆成独立 PR，在依赖栏列出关联 PR）。开 PR 前先同步最新的 `origin/main`，按 [.github/PULL_REQUEST_TEMPLATE.md](./.github/PULL_REQUEST_TEMPLATE.md) 填写 PR 描述，并在本地运行 `npm run test:contracts`。

2. 合并门槛：所有 PR（含核心改动、界面改动、纯文档与模板改动，不留例外）合入 main 前均需 CI 全绿，并由协调方（协调助理）取得主人批准后再由项目负责人执行合并；核心改动（组网与安全、被控端与虚拟显示器、发布与更新等）另需代码审查通过。

3. 工作线会话不要自己合并 PR，不得跳过协调方请示主人批准的环节。

4. 两条工作线都改到共用核心时，由项目负责人安排先后，后合并的一条先同步 main 再合并。

5. PR 合并后，由项目负责人删除对应的分支和工作目录；工作线下次开工前先同步 `origin/main`。

6. 开源仓库 `ehomekevin/polaris-remote` 的同步每次先请示主人批准，在 main 为绿时由项目负责人执行，各会话不要自己运行 `npm run repo:sync`。

### 审查三轮上限

同一 PR 第三轮修复复审仍未通过，立即转三方会审；Opus、Codex、Antigravity 各出根因方案，汇总共识后派一个 worker 修，不派第四轮补丁。更换模型或人员沿用该 PR 轮次。三方会审由协调方（协调助理）组织。

完整的开发、审查、合并、高危审批、CI 门禁与真机验收分工见 [docs/ROLES.md](./docs/ROLES.md)。

## 工作闭环

与上述合并流程及 [docs/ROLES.md](./docs/ROLES.md) 分工衔接，本仓库执行「上下文 → 审查前自动检查 → 独立审查 → 每周复盘」工作闭环：

1. **上下文**：任务书一次给全，明确目标、范围与不做什么、可判定的验收标准、汇报格式和本轮第几轮。worker 开工先按本文件 AOCI 章节接入，用索引定位候选，再沿任务相关链接和源码引用核实全部入口（不以索引替代直接源码证据，与上方「建立、生成和恢复认知」第 2 条一致），同时读 `AGENTS.md`、状态文件和 skill 已知坑。长期规则写进仓库文件或 skill，不靠聊天口头交代。

2. **审查前自动检查**：能用脚本判定的问题在交审查前由脚本挡住，覆盖清单包括：
   - 本机绝对路径
   - 凭据（密钥、Token、证书等）
   - 只查未暂存变动的空白检查
   - AOCI 索引与基线不一致
   - 多文件语法检查只查首个
   - 测试未隔离 `HOME`
   - 其他可机械判定的同类问题

   自动检查脚本待协调方推广的试点成果到位后接入，此处先定规则与清单，接入前按清单自检并执行仓库既有校验。所有修复类改动必须附带「撤掉修复就失败」的测试。

3. **独立审查**：由协调方派新会话的 Codex 审查；界面改动另附三种宽度截图。第三轮修复复审仍未通过时按上方「审查三轮上限」转三方会审，换人或换模型接手沿用轮次。规则不明导致反复时，先请协调方定规则再继续修改。

4. **每周复盘**：协调方每周一复盘全部审查报告，统计几轮过审、首轮通过率与问题类别。同一类问题出现两次即固化为自动检查或写进 skill 已知坑，不靠改提示词。

5. **worker 汇报与复发预防**：worker 汇报必须写明：跑了哪些检查和测试（具体命令和结果）、用没用 AOCI、哪些没验证（含被跳过或受平台/工具链限制未执行的用例）。审查发现回来时先判断以前是否出现过，出现过就同步补充自动检查或写入 skill 已知坑。

### 已知坑

1. **AOCI 条目描述写大**（PR #43、#45 两次被审出）：用前缀或通配代替实际枚举集合，只写成功或拒绝分支而漏掉「无法核对就降级继续」分支，声称跨语言或跨端一致却无测试向量支撑，或把「通常一起发生」写成「必然相随」。写条目时逐条回到源码核实，写不出证据的保证就不写。
2. **新工作树缺依赖或原生产物导致本地测试漏跑或卡住**（多次文档 PR 曾出现）：新工作树未装依赖，或仅跑 `npm run build`（仅构建 TypeScript 与 Vite，不含原生产物）就直接跑契约测试，会在需要 Rust PTY（第 7 项）或 macOS Swift 媒体引擎（第 8a、15a 项）处失败或跳过。开 PR 前先按序执行 `npm ci`（不改 `package-lock.json`）、`npm run build:terminal-host`（macOS 另跑 `npm run build:media-engine`）与 `npm run build`，再在隔离的临时 `HOME` 下实跑 `npm run test:contracts`，如实记录命令、结果、耗时以及缺产物或工具链时的未执行/跳过范围。
3. **审查轮次首提多计**：首次提交 PR 时误填轮次 `1` 而非 `0`，导致轮次多计一轮。首次提交轮次一律填 `0`，仅在按审查意见修复后逐轮递增，更换模型或人员沿用该 PR 轮次。
4. **缺少已编译的 Rust PTY 产物会阻断整条契约链，且 Linux CI 存在平台与快照跳过**：`tests/protocol-contract.test.mjs` 第 7 项断言 `native/bin/easyremote-terminal-host` 存在，缺少该产物时套件会在第 7 项失败退出导致后续协议用例均不执行，`package.json` 中 `test:contracts` 的 `&&` 也会阻断其余 10 个测试文件自动运行，且 `EASYREMOTE_CONTRACT_ONLY` 仅支持第 `8`、`13` 组；同时 Linux CI 会跳过 `8a`、`13a`、`exit-cleanup` 的 macOS 原生插件测试（`15a` 不进 `darwin` 分支），开源快照二次回归还会按设计跳过 `19a`、`26`、`27`、`Update 2a`、`Relay 4b`、`Edge WS auth`。缺少已编译的 Rust PTY 产物（如无 Rust 工具链）时，先在隔离临时 `HOME` 下分别运行其余 10 个测试文件（`HOME="$tmp_home" node tests/<name>.test.mjs`），按平台与产物条件可用 `HOME="$tmp_home" EASYREMOTE_CONTRACT_ONLY=8,13 node tests/protocol-contract.test.mjs` 单跑第 `8`、`13` 组，第 7 项及 Linux 可执行的其余协议用例交由 CI 覆盖，并在报告与 PR 正文中明确写出本地未执行的其余协议用例以及 Linux CI 跳过/未执行项。
