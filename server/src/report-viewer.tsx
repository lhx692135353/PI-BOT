import React from "react";
import { createRoot } from "react-dom/client";
import { Markdown } from "@pi-bot/markdown/react";
import "@pi-bot/markdown/styles";

const target = document.getElementById("content")!;
const id = location.pathname.split("/").at(-1)!;
const ticket = new URLSearchParams(location.hash.slice(1)).get("token");
history.replaceState(null, "", location.pathname + location.search);
const toolbar = document.getElementById("toolbar")!;
const showToolbar = document.getElementById("show-toolbar") as HTMLButtonElement;
const hideToolbar = document.getElementById("hide-toolbar") as HTMLButtonElement;
function setToolbarHidden(hidden: boolean, focus = false) {
  toolbar.hidden = hidden;
  showToolbar.hidden = !hidden;
  const url = new URL(location.href);
  if (hidden) url.searchParams.set("toolbar", "0");
  else url.searchParams.delete("toolbar");
  history.replaceState(null, "", url.pathname + url.search);
  if (focus) (hidden ? showToolbar : hideToolbar).focus();
}
setToolbarHidden(new URLSearchParams(location.search).get("toolbar") === "0");
hideToolbar.addEventListener("click", () => setToolbarHidden(true, true));
showToolbar.addEventListener("click", () => setToolbarHidden(false, true));
const contentUrl = `../${id}/content?ticket=${encodeURIComponent(ticket ?? "")}`;
try {
  const response = await fetch(
    contentUrl,
    { cache: "no-store", referrerPolicy: "no-referrer" },
  );
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "访问已过期，请从聊天卡片重新打开。"
        : "报告暂时无法打开。",
    );
  const mime = (response.headers.get("content-type") ?? "text/markdown").split(";")[0].trim();
  const blob = await response.blob();
  document.title = decodeURIComponent(
    response.headers.get("x-report-title") ?? "报告",
  );
  document.querySelector("header strong")!.textContent = document.title;
  const download = document.getElementById("download") as HTMLAnchorElement;
  download.href = URL.createObjectURL(
    blob,
  );
  download.download = decodeURIComponent(response.headers.get("x-report-name") ?? `${id}.md`);
  download.hidden = false;
  if (mime === "text/html") {
    document.body.classList.add("html-preview");
    const frame = document.createElement("iframe");
    frame.title = document.title;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    // Load as its own document so inline HTML scripts use the sandboxed HTML policy,
    // without relaxing the viewer's script policy or granting the page our origin.
    frame.src = contentUrl;
    target.replaceChildren(frame);
  } else if (["image/png", "image/jpeg", "image/webp"].includes(mime)) {
    const image = document.createElement("img");
    image.alt = document.title; image.src = download.href;
    image.style.cssText = "display:block;max-width:100%;height:auto;margin:auto;border-radius:12px";
    target.replaceChildren(image);
  } else if (mime.startsWith('application/pdf')) {
    const frame=document.createElement('iframe'); frame.title=document.title;frame.src=download.href;frame.style.cssText='width:100%;height:80vh;border:0';target.replaceChildren(frame);
  } else if (!mime.startsWith('text/')) {
    target.textContent='文件已就绪，请点击下载，使用适合此文件的应用打开。';
  } else {
    const text = await blob.text();
    createRoot(target).render(<Markdown source={text}/>);
  }
} catch (error) {
  target.textContent =
    error instanceof Error ? error.message : "报告暂时无法打开。";
}
