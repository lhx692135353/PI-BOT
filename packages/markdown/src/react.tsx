import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bindMarkdown, hasSelection, renderMarkdown, type MarkdownHost } from "./index.js";

/** One selection surface; a live selection freezes updates until released. */
export function Markdown({source,className,host}:{source:string;className?:string;host?:MarkdownHost}) {
  const root=useRef<HTMLDivElement>(null), latest=useRef(source); latest.current=source;
  const [shown,setShown]=useState(source);
  const callbacks=useRef(host);callbacks.current=host;
  useEffect(()=>{if(root.current&&!hasSelection(root.current))setShown(source);},[source]);
  const [preview,setPreview]=useState<{src:string;alt:string}|null>(null);
  useEffect(()=>{if(!preview)return;const onKey=(e:KeyboardEvent)=>{if(e.key==="Escape")setPreview(null);};window.addEventListener("keydown",onKey);return()=>window.removeEventListener("keydown",onKey);},[preview]);
  useLayoutEffect(()=>bindMarkdown(root.current!,{
    copy:text=>callbacks.current?.copy?callbacks.current.copy(text):navigator.clipboard.writeText(text),
    openLink:href=>callbacks.current?.openLink?callbacks.current.openLink(href):window.open(href,"_blank","noopener,noreferrer"),
    previewImage:(src,alt)=>{if(callbacks.current?.previewImage)callbacks.current.previewImage(src,alt);else setPreview({src,alt});},
    selection:active=>{callbacks.current?.selection?.(active);if(!active)setShown(latest.current);},
  }),[]);
  // Keep the prop identity stable so a parent update cannot rewrite selected DOM.
  const html=useMemo(()=>({__html:renderMarkdown(shown)}),[shown]);
  return <>
    <div ref={root} className={`pi-markdown ${className??""}`} dangerouslySetInnerHTML={html}/>
    {preview&&<div className="pi-markdown-lightbox" role="dialog" aria-modal="true" aria-label={preview.alt} onClick={()=>setPreview(null)}><button type="button" autoFocus aria-label="关闭图片" onClick={()=>setPreview(null)}>×</button><img src={preview.src} alt={preview.alt} onClick={e=>e.stopPropagation()}/></div>}
  </>;
}
