"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FileUp, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MAX_PROMPT_TEXT_BYTES } from "@/lib/export-request";

interface PromptTextInputProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onReadStateChange?: (field: string, reading: boolean) => void;
  placeholder?: string;
  rows?: number;
  className?: string;
}

/** Editable prompt text with local, bounded file import. No file is uploaded. */
export function PromptTextInput({
  id, label, value, onChange, onReadStateChange, placeholder, rows, className,
}: PromptTextInputProps) {
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const latestValue = useRef(value);
  const notifyReadState = useRef(onReadStateChange);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const bytes = new TextEncoder().encode(value).byteLength;
  const error = bytes > MAX_PROMPT_TEXT_BYTES
    ? "This field exceeds 200 KB. Shorten the text before copying or exporting."
    : fileError;

  useEffect(() => { latestValue.current = value; }, [value]);
  useEffect(() => { notifyReadState.current = onReadStateChange; }, [onReadStateChange]);
  useEffect(() => () => {
    request.current += 1;
    notifyReadState.current?.(field, false);
  }, [field]);

  const changeReadState = (next: boolean) => {
    setReading(next);
    notifyReadState.current?.(field, next);
  };

  const loadFiles = async (files: FileList | File[]) => {
    if (!files.length) return;
    const currentRequest = ++request.current;
    const previousValue = value;
    setFileError(null);
    changeReadState(false);
    if (files.length !== 1) {
      setFileError("Choose one text file at a time.");
      return;
    }
    const file = files[0];
    if (file.size > MAX_PROMPT_TEXT_BYTES) {
      setFileError("This file exceeds 200 KB. Choose a smaller file or paste a shorter excerpt.");
      return;
    }
    if (!file.size) {
      setFileError("This file is empty. Choose a text file with content.");
      return;
    }
    if (/^(?:image\/|audio\/|video\/|application\/(?:pdf|zip|gzip|x-7z-compressed|x-rar-compressed)(?:$|;))/i.test(file.type)) {
      setFileError("Choose a UTF-8 text or code file, such as Markdown, JSON, or source code.");
      return;
    }

    changeReadState(true);
    try {
      const buffer = await file.arrayBuffer();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      // Binary files may contain valid UTF-8 bytes. NUL/control bytes are not
      // useful prompt text; reject them instead of silently changing the file.
      if (new Uint8Array(buffer).some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) {
        throw new Error("binary_file");
      }
      if (request.current !== currentRequest || latestValue.current !== previousValue) return;
      onChange(text);
    } catch {
      if (request.current === currentRequest && latestValue.current === previousValue) {
        setFileError("Could not read this file as UTF-8 text. Choose a text or code file, or paste its contents.");
      }
    } finally {
      if (request.current === currentRequest) changeReadState(false);
    }
  };

  return (
    <div
      className="space-y-2"
      onDragOver={(event) => {
        if (!Array.from(event.dataTransfer.types).includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void loadFiles(event.dataTransfer.files);
      }}
    >
      <Textarea
        id={id}
        aria-label={label}
        value={value}
        onChange={(event) => {
          // A slow file read must never replace text typed or pasted meanwhile.
          request.current += 1;
          changeReadState(false);
          setFileError(null);
          onChange(event.target.value);
        }}
        placeholder={placeholder}
        rows={rows}
        className={className}
        error={error ?? undefined}
        aria-describedby={`${id}-file-hint${error ? ` ${id}-error` : ""}`}
      />
      <input
        ref={input}
        id={`${id}-file`}
        type="file"
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          void loadFiles(files);
        }}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()} aria-controls={id}>
          {reading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileUp className="mr-2 h-4 w-4" />}
          {value ? "Replace with file" : "Load text file"}
        </Button>
        <span role="status" className="text-xs text-muted-foreground">
          {reading ? "Reading file…" : `${Math.ceil(bytes / 1024)} / 200 KB`}
        </span>
      </div>
      <p id={`${id}-file-hint`} className="text-xs text-muted-foreground">
        Choose or drop one UTF-8 text file, up to 200 KB. Its contents replace this field and stay editable in your browser.
      </p>
    </div>
  );
}
