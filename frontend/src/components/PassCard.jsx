import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { formatShortCode } from "../lib/crypto";

export default function PassCard({ pass, onClose }) {
  const [copiedField, setCopiedField] = useState("");

  if (!pass) return null;

  const formattedCode = pass.formattedCode || formatShortCode(pass.code);

  const copyText = async (label, value) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(label);
      setTimeout(() => setCopiedField(""), 1800);
    } catch {
      // fallback
    }
  };

  return (
    <div className="pass-card">
      <div className="pass-card-top">
        <div>
          <span className="eyebrow">XENTRY · OFFICIAL EVENT PASS</span>
          <h3>{pass.workshopName || "Technical Workshop"}</h3>
          {pass.workshopRoom && <p className="muted-sm">{pass.workshopRoom}</p>}
        </div>
        <span className={`pill ${pass.usedAt ? "pill-used" : "pill-valid"}`}>
          {pass.usedAt ? "CHECKED IN" : "VALID · UNUSED"}
        </span>
      </div>

      <div className="pass-card-body">
        <div className="qr-frame">
          <QRCodeSVG
            value={pass.token}
            size={196}
            level="M"
            includeMargin
            bgColor="#ffffff"
            fgColor="#0f172a"
          />
        </div>

        <div className="pass-details">
          <div className="detail-row">
            <span className="detail-label">Student</span>
            <strong>{pass.studentName}</strong>
          </div>
          <div className="detail-row">
            <span className="detail-label">Roll No</span>
            <strong>
              {pass.rollNo}
              {pass.department ? ` · ${pass.department}` : ""}
            </strong>
          </div>
          <div className="detail-row">
            <span className="detail-label">Manual Fallback Code</span>
            <strong className="short-code-display">{formattedCode}</strong>
          </div>
          {pass.usedAt && (
            <div className="detail-row">
              <span className="detail-label">Used At</span>
              <strong>
                {new Date(pass.usedAt).toLocaleTimeString()} ({pass.usedByGate})
              </strong>
            </div>
          )}
        </div>
      </div>

      <div className="pass-card-actions no-print">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => copyText("code", formattedCode)}
        >
          {copiedField === "code" ? "Copied Code!" : "Copy Short Code"}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => copyText("token", pass.token)}
        >
          {copiedField === "token" ? "Copied QR Token!" : "Copy QR Token"}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => window.print()}
        >
          Print Pass
        </button>
        {onClose && (
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        )}
      </div>
    </div>
  );
}
