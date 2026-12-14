const inputCode = document.getElementById("inputCode");
const outputCode = document.getElementById("outputCode");

const runBtn = document.getElementById("runBtn");
const runBtnText = document.getElementById("runBtnText");
const clearBtn = document.getElementById("clearBtn");
const copyBtn = document.getElementById("copyBtn");

const inputCount = document.getElementById("inputCount");
const outputCount = document.getElementById("outputCount");
const statusText = document.getElementById("statusText");

const findingsContainer = document.getElementById("findings");
const detectionCount = document.getElementById("detectionCount");


function updateCharacterCount() {
    inputCount.textContent = `${inputCode.value.length} characters`;
    outputCount.textContent = `${outputCode.value.length} characters`;
}


function setStatus(message, type = "normal") {
    statusText.textContent = message;

    if (type === "error") {
        statusText.style.color = "#ff6b78";
    } else if (type === "success") {
        statusText.style.color = "#48d597";
    } else {
        statusText.style.color = "#858596";
    }
}


function renderFindings(findings) {
    findingsContainer.replaceChildren();

    if (!Array.isArray(findings) || findings.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "No suspicious patterns detected.";
        findingsContainer.appendChild(empty);

        detectionCount.textContent = "0 detections";
        return;
    }

    let total = 0;

    findings.forEach((finding) => {
        total += Number(finding.count) || 0;

        const item = document.createElement("div");
        item.className = "finding-item";

        const title = document.createElement("strong");
        title.textContent = finding.description || finding.type || "Unknown";

        const detail = document.createElement("span");
        detail.textContent = `${finding.count} occurrence(s)`;

        item.appendChild(title);
        item.appendChild(detail);

        findingsContainer.appendChild(item);
    });

    detectionCount.textContent = `${total} detections`;
}


async function deobfuscateCode() {
    const code = inputCode.value;

    if (!code.trim()) {
        setStatus("Please enter JavaScript code first.", "error");
        return;
    }
    if (code.length > 200000) {
    setStatus("Input terlalu besar (maks 200.000 karakter). Potong kodenya dulu.", "error");
    return;
}

    runBtn.disabled = true;
    runBtnText.textContent = "Processing...";
    setStatus("Analyzing your JavaScript code...");

    try {
        const response = await fetch("/api/deobfuscate", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                code: code
            })
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.error || "Request failed.");
        }

        outputCode.value = result.output || "";
        renderFindings(result.findings || []);

        updateCharacterCount();

        setStatus("Processing completed successfully.", "success");

    } catch (error) {
        console.error("Deobfuscation error:", error);
        setStatus(error.message || "Something went wrong.", "error");

    } finally {
        runBtn.disabled = false;
        runBtnText.textContent = "Deobfuscate Code";
    }
}


// Event listeners

runBtn.addEventListener("click", deobfuscateCode);


clearBtn.addEventListener("click", () => {
    inputCode.value = "";
    outputCode.value = "";

    renderFindings([]);
    updateCharacterCount();

    setStatus("Editor cleared.");
});


copyBtn.addEventListener("click", async () => {
    if (!outputCode.value) {
        setStatus("There is no output to copy.", "error");
        return;
    }

    try {
        await navigator.clipboard.writeText(outputCode.value);
        setStatus("Output copied to clipboard.", "success");
    } catch (error) {
        setStatus("Could not access clipboard.", "error");
    }
});


inputCode.addEventListener("input", updateCharacterCount);
outputCode.addEventListener("input", updateCharacterCount);


// Initial state
updateCharacterCount();
renderFindings([]);