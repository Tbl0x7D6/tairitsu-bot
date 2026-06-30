# tairitsu-bot 默认沙箱镜像
#
# 目的：把「每轮对话里 apt 装 python/pip + pip 装科学计算库」挪到镜像构建期，
# 让常见 Python 任务（算数 / 画图 / 数据处理 / 数学求解 / 抓取）开箱即跑。
# 对照案例：data/obs/d7132b57.jsonl 里「作图求解 cosx=0.5x」光装环境就花掉
# ~45s（apt python3-pip 25s + pip numpy/matplotlib/scipy 20s），用本镜像后趋近于 0。
#
# 构建与接线见 README「沙箱镜像」一节，以及 src/sandbox/docker.ts 的 DEFAULT_IMAGE。

FROM debian:bookworm-slim

# obscura 架构映射：Docker TARGETARCH（amd64/arm64）→ obscura release 命名（x86_64/aarch64）。
# 默认按 x86_64 构建；ARM 机器上 `docker build --build-arg TARGETARCH=arm64`。
ARG TARGETARCH=amd64

# 基础运行时：Python + pip + 常用系统工具。
#  - build-essential：偶发没有预编译 wheel 的源码包也能就地编译；
#  - curl/ca-certificates/git：下载、抓取、克隆常用仓库；
#  - fonts-noto-cjk：matplotlib 画中文标签/标题时不至于全是方块。
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        python3 \
        python3-pip \
        python3-venv \
        build-essential \
        fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

# 去掉 PEP 668 的 EXTERNALLY-MANAGED 标记，容器内 `pip install xxx` 直接可用，
# 不必每次加 --break-system-packages（沙箱一次性、与宿主隔离，承担这个风险可接受）。
RUN rm -f /usr/lib/python3.*/EXTERNALLY-MANAGED

# 预装常见 Python 任务所需库（科学计算 / 画图 / 数据处理 / 符号求解 / 图像 / 抓取）。
# 选型偏「常用 + 有 manylinux wheel」，避免镜像里堆冷门大包。
RUN pip3 install --no-cache-dir \
        numpy \
        scipy \
        matplotlib \
        seaborn \
        pandas \
        sympy \
        Pillow \
        requests \
        beautifulsoup4 \
        lxml \
        openpyxl \
    && rm -rf /root/.cache/pip

# LaTeX：排版数学公式 / 文档 / 生成 PDF。选 texlive 子集（不装 -full，省几 GB），
# 覆盖最常见的 pdflatex/xelatex + 中文（ctex/xeCJK）+ 科学宏包场景。
#  - texlive-xetex：xelatex，Unicode/CJK 友好，编译中文文档首选；
#  - texlive-lang-chinese：ctex / xeCJK / 中文断行与标点；
#  - texlive-latex-extra + texlive-science：大量常用宏包（tikz 扩展、siunitx、algorithmic 等）；
#  - latexmk：自动多遍编译，处理目录/交叉引用，一行 `latexmk -pdf doc.tex` 即可；
#  - 中文字体复用上方 fonts-noto-cjk（ctex 默认 fontset 会找到 Noto CJK）。
RUN apt-get update && apt-get install -y --no-install-recommends \
        texlive-latex-base \
        texlive-latex-recommended \
        texlive-latex-extra \
        texlive-xetex \
        texlive-lang-chinese \
        texlive-fonts-recommended \
        texlive-science \
        latexmk \
    && rm -rf /var/lib/apt/lists/*

# Headless 浏览器（obscura）：补上 requests/curl 抓不动的能力缺口（SPA / 动态渲染 / 需跑 JS 的页面）。
# 模型经 bash 调 `obscura fetch <url> --dump markdown` 抓网页。Rust 单二进制 + worker，无 Chrome 依赖。
# bookworm 是 glibc 2.36，满足 obscura 要求的 2.35+。release 含 obscura 与 obscura-worker，同目录放齐。
RUN case "$TARGETARCH" in \
        amd64) OBS_ARCH=x86_64 ;; \
        arm64) OBS_ARCH=aarch64 ;; \
        *) echo "不支持的架构: $TARGETARCH" >&2; exit 1 ;; \
    esac && \
    curl -fL -o /tmp/obscura.tar.gz \
        "https://github.com/h4ckf0r0day/obscura/releases/latest/download/obscura-${OBS_ARCH}-linux.tar.gz" && \
    tar xzf /tmp/obscura.tar.gz -C /usr/local/bin obscura obscura-worker && \
    rm /tmp/obscura.tar.gz && \
    (obscura --version || obscura --help) >/dev/null

# docker.ts 创建容器时会再显式设 WorkingDir=/workspace；此处仅作兜底。
# matplotlib 默认字体是 DejaVu Sans（无中文字形）。写一份用户级 matplotlibrc
# 覆盖默认值指向 Noto CJK，模型画中文标题/标签时不用额外设 rcParams 也不缺字。
# （用单独文件覆盖，不动包内 matplotlibrc，避免「duplicate key」警告。）
RUN mkdir -p /root/.config/matplotlib && \
    printf 'font.family: sans-serif\nfont.sans-serif: Noto Sans CJK JP, Noto Sans CJK SC, DejaVu Sans\naxes.unicode_minus: False\n' \
    > /root/.config/matplotlib/matplotlibrc

WORKDIR /workspace

# sleep infinity 由 docker.ts 的 Cmd 覆盖；保持镜像可独立 docker run 进交互。
CMD ["sleep", "infinity"]
