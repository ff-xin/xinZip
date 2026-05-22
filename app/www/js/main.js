(function () {
    const state = {
        filePath: "",
        info: null,
        jobId: "",
        timer: null,
        passwordRetryPrompted: false,
        pendingOutputDir: "",
    };

    const $ = (id) => document.getElementById(id);

    const els = {
        toolStatus: $("toolStatus"),
        archiveType: $("archiveType"),
        fileName: $("fileName"),
        filePath: $("filePath"),
        partCount: $("partCount"),
        outputDir: $("outputDir"),
        partsList: $("partsList"),
        refreshBtn: $("refreshBtn"),
        extractBtn: $("extractBtn"),
        actionHint: $("actionHint"),
        jobState: $("jobState"),
        progressPanel: $("progressPanel"),
        progressFill: $("progressFill"),
        progressText: $("progressText"),
        passwordDialog: $("passwordDialog"),
        passwordForm: $("passwordForm"),
        passwordInput: $("passwordInput"),
        passwordToggleBtn: $("passwordToggleBtn"),
        closeDialogBtn: $("closeDialogBtn"),
        closePasswordBtn: $("closePasswordBtn"),
        resultDialog: $("resultDialog"),
        resultOutputDir: $("resultOutputDir"),
        closeResultDialogBtn: $("closeResultDialogBtn"),
        confirmResultDialogBtn: $("confirmResultDialogBtn"),
    };

    function getQueryPath() {
        const params = new URLSearchParams(window.location.search);
        return params.get("path") || "";
    }

    function getApiBaseUrl() {
        const apiUrl = new URL("api.cgi", window.location.href);
        const indexMarker = "/index.cgi";
        const indexPosition = apiUrl.pathname.indexOf(indexMarker);

        if (indexPosition >= 0) {
            apiUrl.pathname = `${apiUrl.pathname.slice(0, indexPosition)}/api.cgi`;
        }

        apiUrl.search = "";
        apiUrl.hash = "";
        return apiUrl;
    }

    function apiUrl(api, params) {
        const url = getApiBaseUrl();
        url.searchParams.set("api", api);
        Object.entries(params || {}).forEach(([key, value]) => {
            url.searchParams.set(key, value);
        });
        return url.toString();
    }

    async function requestJson(url, options) {
        const response = await fetch(url, options);
        const contentType = response.headers.get("content-type") || "";
        const data = contentType.includes("application/json")
            ? await response.json()
            : { success: false, msg: await response.text() };

        if (!response.ok) {
            throw new Error(data.msg || `请求失败：HTTP ${response.status}`);
        }

        if (!data.success) {
            throw new Error(data.msg || "请求失败");
        }
        return data;
    }

    function formatSize(size) {
        if (!Number.isFinite(size)) {
            return "-";
        }

        const units = ["B", "KB", "MB", "GB", "TB"];
        let value = size;
        let index = 0;
        while (value >= 1024 && index < units.length - 1) {
            value /= 1024;
            index += 1;
        }
        return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
    }

    function detectArchiveTypeLabel(filePath) {
        const lowerPath = String(filePath || "").toLowerCase();
        if (lowerPath.endsWith(".part1.rar")) {
            return "RAR";
        }

        if (/\.zip(?:\.\d{3,})?$/.test(lowerPath) || /\.z\d{2,}$/.test(lowerPath)) {
            return "ZIP";
        }

        if (lowerPath.endsWith(".001")) {
            return "7Z";
        }

        return "VOL";
    }

    function setStatus(kind, text) {
        els.toolStatus.className = `status-pill ${kind || ""}`.trim();
        els.toolStatus.textContent = text;
    }

    function setMessage(message) {
        els.actionHint.textContent = message;
        console.info("[xinZip]", message);
    }

    function setAction(enabled, text) {
        els.extractBtn.disabled = !enabled;
        setMessage(text);
    }

    function setProgress(percent, text) {
        const safePercent = Math.max(0, Math.min(100, Math.round(percent)));
        els.progressPanel.hidden = false;
        els.progressFill.style.width = `${safePercent}%`;
        els.progressText.textContent = `${safePercent}%`;

        if (text) {
            els.jobState.textContent = text;
        }
    }

    function hideProgress() {
        els.progressPanel.hidden = true;
        els.progressFill.style.width = "0%";
        els.progressText.textContent = "0%";
        els.jobState.textContent = "未开始";
    }

    function parseProgress(log) {
        const matches = String(log || "").match(/\b(\d{1,3})%/g);
        if (!matches || matches.length === 0) {
            return null;
        }

        const latest = Number.parseInt(matches[matches.length - 1], 10);
        return Number.isFinite(latest) ? latest : null;
    }

    function renderParts(parts) {
        if (!parts || parts.length === 0) {
            els.partsList.innerHTML = '<p class="empty-text">未识别到分卷文件。</p>';
            return;
        }

        els.partsList.innerHTML = parts.map((part) => `
            <div class="part-item" title="${escapeHtml(part.path)}">
                <span class="part-name">${escapeHtml(part.name)}</span>
                <span class="part-size">${formatSize(part.size)}</span>
            </div>
        `).join("");
    }

    function escapeHtml(value) {
        return String(value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function toolStatusText(tool) {
        if (tool.source === "bundled") {
            return "内置 7z 就绪";
        }

        if (tool.source === "env") {
            return "指定 7z 就绪";
        }

        return "系统 7z 就绪";
    }

    function renderInfo(data) {
        state.info = data;
        state.passwordRetryPrompted = false;
        state.pendingOutputDir = "";
        els.archiveType.textContent = detectArchiveTypeLabel(data.filePath);
        els.fileName.textContent = data.fileName;
        els.filePath.textContent = data.filePath;
        els.partCount.textContent = String(data.partCount);
        els.outputDir.textContent = data.outputDir;
        renderParts(data.parts);

        if (data.tool.available) {
            setStatus("ok", toolStatusText(data.tool));
            setAction(data.partCount > 0, data.partCount > 0 ? "检测完成，可以开始解压。" : "未找到分卷文件。");
        } else {
            setStatus("fail", "缺少 7z");
            setAction(false, "未找到 7z 解压工具。");
        }
    }

    async function loadInfo() {
        clearInterval(state.timer);
        state.jobId = "";
        hideProgress();
        setMessage("正在检测文件与解压工具...");
        state.filePath = getQueryPath();

        if (!state.filePath) {
            setStatus("fail", "无文件");
            setAction(false, "请从 fnOS 文件管理器右键 .001、.zip 或 .part1.rar 分卷首卷文件打开。");
            els.archiveType.textContent = "VOL";
            els.fileName.textContent = "未接收到文件路径";
            els.filePath.textContent = "当前入口只支持从文件管理器右键 .001、.zip 或 .part1.rar 分卷首卷文件打开。";
            els.partCount.textContent = "-";
            els.outputDir.textContent = "-";
            els.partsList.innerHTML = '<p class="empty-text">没有可处理的右键文件。</p>';
            return;
        }

        try {
            setStatus("", "检测中");
            setAction(false, "正在检测文件与解压工具...");
            els.archiveType.textContent = detectArchiveTypeLabel(state.filePath);
            els.fileName.textContent = "已接收到文件路径，正在检测";
            els.filePath.textContent = state.filePath;
            const data = await requestJson(apiUrl("info", { path: state.filePath }));
            renderInfo(data.data);
        } catch (error) {
            setStatus("fail", "不可用");
            setAction(false, error.message);
        }
    }

    function openPasswordDialog() {
        els.passwordInput.value = "";
        els.passwordInput.type = "password";
        updatePasswordToggle(false);
        els.passwordDialog.hidden = false;
        window.setTimeout(() => els.passwordInput.focus(), 0);
    }

    function closePasswordDialog() {
        els.passwordDialog.hidden = true;
    }

    function openResultDialog(outputDir) {
        els.resultOutputDir.textContent = outputDir || "-";
        els.resultDialog.hidden = false;
    }

    function closeResultDialog() {
        els.resultDialog.hidden = true;
    }

    async function startExtract(password) {
        closePasswordDialog();
        clearInterval(state.timer);
        state.passwordRetryPrompted = Boolean(password);
        setProgress(0, "启动中");
        setStatus("", "解压中");
        setAction(false, "正在解压，请勿关闭窗口。");

        try {
            const data = await requestJson(apiUrl("extract"), {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    api: "extract",
                    path: state.filePath,
                    password,
                    outputDir: state.pendingOutputDir,
                }),
            });

            state.jobId = data.data.jobId;
            state.pendingOutputDir = data.data.outputDir || state.pendingOutputDir;
            els.outputDir.textContent = data.data.outputDir;
            setProgress(1, "运行中");
            pollStatus();
            state.timer = window.setInterval(pollStatus, 1500);
        } catch (error) {
            setStatus("fail", "失败");
            setAction(true, error.message || "任务启动失败，可以检查后重试。");
        }
    }

    async function pollStatus() {
        if (!state.jobId) {
            return;
        }

        try {
            const data = await requestJson(apiUrl("status", { jobId: state.jobId }));
            const job = data.data;
            const progress = parseProgress(job.log);

            if (progress !== null) {
                setProgress(progress, statusText(job.status));
            } else if (job.status === "running") {
                setProgress(1, "运行中");
            }

            if (job.status === "success") {
                clearInterval(state.timer);
                setStatus("ok", "完成");
                setProgress(100, "已完成");
                state.pendingOutputDir = "";
                setAction(true, `解压完成，输出目录：${job.outputDir}`);
                openResultDialog(job.outputDir);
            } else if (job.status === "failed") {
                clearInterval(state.timer);
                setStatus("fail", "失败");
                handleFailedJob(job);
            }
        } catch (error) {
            setAction(false, `状态轮询失败：${error.message}`);
        }
    }

    function handleFailedJob(job) {
        if (!state.passwordRetryPrompted && shouldAskPassword(job)) {
            state.pendingOutputDir = job.outputDir || state.pendingOutputDir;
            els.outputDir.textContent = state.pendingOutputDir || "-";
            setAction(true, "压缩包需要密码，请输入密码后继续。");
            openPasswordDialog();
            return;
        }

        state.pendingOutputDir = "";
        setAction(true, job.error || "解压失败，可以确认密码与分卷完整性后重试。");
    }

    function shouldAskPassword(job) {
        const text = String(job.log || "").toLowerCase();
        return [
            "encrypted",
            "wrong password",
            "password is incorrect",
            "enter password",
            "can not open encrypted",
            "data error in encrypted",
        ].some((keyword) => text.includes(keyword.toLowerCase()));
    }

    function updatePasswordToggle(visible) {
        els.passwordToggleBtn.classList.toggle("is-visible", visible);
        els.passwordToggleBtn.setAttribute("aria-label", visible ? "隐藏密码" : "显示密码");
        els.passwordToggleBtn.setAttribute("title", visible ? "隐藏密码" : "显示密码");
    }

    function togglePasswordVisibility() {
        const visible = els.passwordInput.type === "password";
        els.passwordInput.type = visible ? "text" : "password";
        updatePasswordToggle(visible);
        els.passwordInput.focus();
    }

    function statusText(status) {
        const map = {
            running: "运行中",
            success: "已完成",
            failed: "失败",
        };
        return map[status] || "未知";
    }

    els.refreshBtn.addEventListener("click", loadInfo);
    els.extractBtn.addEventListener("click", () => startExtract(""));
    els.closeDialogBtn.addEventListener("click", closePasswordDialog);
    els.closePasswordBtn.addEventListener("click", closePasswordDialog);
    els.closeResultDialogBtn.addEventListener("click", closeResultDialog);
    els.confirmResultDialogBtn.addEventListener("click", closeResultDialog);
    els.passwordToggleBtn.addEventListener("click", togglePasswordVisibility);
    els.passwordForm.addEventListener("submit", (event) => {
        event.preventDefault();
        startExtract(els.passwordInput.value);
    });
    els.passwordDialog.addEventListener("click", (event) => {
        if (event.target === els.passwordDialog) {
            closePasswordDialog();
        }
    });
    els.resultDialog.addEventListener("click", (event) => {
        if (event.target === els.resultDialog) {
            closeResultDialog();
        }
    });

    loadInfo();
}());
