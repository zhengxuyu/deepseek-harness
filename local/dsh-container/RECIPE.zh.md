# dsh-container 快速上手

在 `openclaw-task` 镜像上装好 dsh，用它跑一个 headless 任务。各文件的作用见 [`local/README.zh.md`](../README.zh.md#dsh-container)，`launch.sh` 的全部参数见它开头的注释。

## 1. 准备底座镜像

底座默认是 `openclaw-task:latest`：openclaw 沙箱镜像，来自 `wypush123pop321-beep/openclaw-task` 仓库 `feat/docker-sandbox` 分支的 `docker/Dockerfile`。它的构建需要那个仓库里未入库的证书和网关文件，所以要在那个仓库里构建，不能在这里构建。

```sh
docker image inspect openclaw-task:latest >/dev/null && echo ok
```

也可以换成 PaperBench 的 `pb-env:latest` 作底座，构建时加 `--build-arg BASE_IMAGE=pb-env:latest`。两种底座最后装的是同一个 dsh 构建、同一套启动脚本和补丁。

## 2. 构建 dsh 镜像

在仓库根目录执行。dsh 必须用 commit 固定，不能用分支名：Docker 会按命令字符串缓存 clone 这一层，用分支名会悄悄复用旧的构建。

```sh
SHA=$(git rev-parse HEAD)          # 或者要测的那个 dsh commit
docker build --platform=linux/amd64 -t openclaw-task-dsh:${SHA:0:12} \
  --build-arg DSH_GIT_REF=$SHA local/dsh-container/
```

在代理后面构建时，Docker 会把 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 传进每一步 `RUN`；openclaw 底座已经信任代理的 CA。

## 3. 准备任务

```sh
mkdir -p ~/dsh-runs && cd ~/dsh-runs
cat > task.txt <<'EOF'
<任务说明：做什么、交付什么、交付到 /home/submission>
EOF
```

容器里的目录按 PaperBench 的约定：

| 路径 | 内容 |
|---|---|
| `/home/agent/full_instructions.txt` | `--task` 指定的文件，只读 |
| `/home/paper` | `--paper` 指定的目录，只读，可选 |
| `/home/submission` | agent 工作的 git 仓库，映射到输出目录的 `submission/` |
| `/home/logs` | 运行记录，映射到输出目录的 `logs/` |

## 4. 设置 key 并检查

key 只按变量名传给容器（`-e VAR`），不会出现在命令行、文件或输出目录里。

```sh
export OPENROUTER_API_KEY=...
LAUNCH=local/dsh-container/launch.sh        # 相对仓库根目录；在别处运行时写成绝对路径
IMG=openclaw-task-dsh:<sha12>
$LAUNCH run1 --image $IMG --check      # 只检查镜像和设置，打印补丁层和 job，不运行
```

## 5. 运行

前台运行，跑完才返回：

```sh
$LAUNCH run1 --image $IMG --task task.txt --time-limit 2
```

后台运行：

```sh
$LAUNCH run1 --image $IMG --task task.txt --time-limit 12 --detach
docker logs -f dsh-run1
```

常用参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--time-limit H` | `1` | agent 可用的小时数，可以是小数 |
| `--model ID` | `deepseek/deepseek-v4.1-flash` | 模型 id |
| `--effort L` | `high` | reasoning effort |
| `--delegation D` | `agent-team` | `agent-team`、`team-mode` 或 `none` |
| `--model-spec F` | DeepSeek flash 系列的声明 | 模型声明的 JSON 文件（上下文窗口、输出上限、reasoning 等级、兼容设置）；换成非 DeepSeek flash 系列的模型时要给 |
| `--provider P` / `--api-key-env V` | `openrouter` / `OPENROUTER_API_KEY` | 换 provider 时一起改 |
| `--mem-limit M` | `14g` | 容器内存上限，含 swap |
| `--paper DIR` | 无 | 挂到 `/home/paper` |
| `--gpus` | 关 | 把宿主机的 GPU 给容器 |
| `--name N` | `dsh-<输出目录名>` | 容器名 |

## 6. 看结果

```sh
cat run1/logs/dsh-run.json            # status、exit_code、elapsed_seconds、commits、restarts
git -C run1/submission log --oneline  # agent 的提交
ls run1/logs/dsh-sessions/            # Lead 和各成员的会话记录
cat run1/launch.json                  # 这次用的镜像、dsh commit 和设置（不含 key）
```

`dsh-run.json` 的 `status`：

| 值 | 含义 |
|---|---|
| `completed` | dsh 正常结束 |
| `timeout` | 到了时间上限 |
| `failed` | 没有完成，原因在 `error` 字段：最后一轮没有完成（例如被输出上限截断）、配置或请求被拒绝（重试也解决不了）、插件没有加载上（`setup: …`），或者瞬时故障反复出现直到重启次数或剩余时间用完 |
| `stopped` | 被人为停止（SIGINT 或 SIGTERM，见第 7 步） |

只有瞬时故障和崩溃会让脚本在时间上限内重新启动 dsh、接着 Lead 原来的会话继续跑：路由自身会重试的那几个错误码、进程被信号杀掉（例如内存不足）、Node 未捕获的异常。`restarts` 是重启的次数，每次尝试的退出码和原因在 `attempts` 里。其他情况不重启。

## 7. 中途停止和清理

```sh
docker exec dsh-run1 pkill -INT -f "dsh --profile"   # dsh 会先保存会话再退出；运行以 status: stopped 结束，不会被重新拉起
docker rm dsh-run1                                    # 只有 --detach 的容器需要手动删
```

## 跑 bench20-harbor 数据集里的 task

`bench20.py` 从 [`Paper-Data/bench20-harbor`](https://huggingface.co/datasets/Paper-Data/bench20-harbor) 取 task，用上面的镜像和 `launch.sh` 跑 dsh。它只下载 task 的 `instruction.md`、`task.toml` 和 `environment/materials/`，下载后按 `MANIFEST.json` 逐个校验 SHA-256；`tests/` 里的隐藏目标论文和 rubric 一律不下载。

```sh
local/dsh-container/bench20.py list                                   # 每个 task 及其时限、内存、CPU
local/dsh-container/bench20.py run rtp-kc-001 --image $IMG            # 模型默认 deepseek/deepseek-v4.1-flash
local/dsh-container/bench20.py run all --image $IMG --model z-ai/glm-5.3 -- --model-spec glm.json
```

- 时限、内存和 CPU 默认取 task.toml 的规定（各 task 不同，以 `bench20.py list` 的输出为准），可以用 `--time-limit`、`--mem-limit`、`--cpus` 覆盖。
- 同时运行的 task 数由 `--parallel` 决定，默认 1。task 数超过它时，命令会一直等到最后一个 task 启动才返回，请放在 `nohup` 或 `tmux` 里运行；`run all` 不会一次启动全部 task。
- 默认后台运行（`launch.sh --detach`）；只跑一个 task 时可以加 `--foreground`。
- 每个 task 一个输出目录，默认在 `~/data/bench20-runs/<task>-<模型>-<时间>/`，里面除了 launch.sh 的记录，还有 `task.md`（实际给 agent 的任务文本）和 `bench20.json`（数据集 commit、task 和设置）。
- 任务文本里的路径改成了这个镜像的约定：`/workspace/materials` → `/home/paper`（材料，只读挂载），`/workspace/submission` → `/home/submission`。
- 和 Harbor 的跑法不同：
  - task 规定的 numpy、scipy 等依赖不会预先安装，底座里没有的，agent 要自己装。用 openclaw-task 的测试替身镜像跑时，numpy 就没有。
  - 镜像能上网，而 task 原本不允许上网。任务文本里“没有一般的互联网访问”那句保留原样。

## 常见报错

| 报错 | 处理 |
|---|---|
| `no image ...; build it` | 先做第 2 步，或者用 `--image` 指定已有的镜像 |
| `OPENROUTER_API_KEY is not set` | 在当前 shell 里 `export` key；换了 provider 时，检查 `--api-key-env` 指的变量 |
| `a container named ... exists` | `docker rm` 掉旧容器，或者用 `--name` 换个名字 |
| `... already holds a run; use a new directory` | 每次运行用一个新的输出目录 |
