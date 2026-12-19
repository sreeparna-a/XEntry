import { useCallback, useEffect, useState } from "react";
import { fetchPasses, fetchWorkshops, issuePass } from "../api";
import PassCard from "../components/PassCard";
import { formatShortCode } from "../lib/crypto";
import { upsertPassInLocalCache } from "../lib/db";
import { notifyLocalCacheChanged } from "../lib/offlineSync";

export default function IssuePage({ isOnline }) {
  const [workshops, setWorkshops] = useState([]);
  const [passes, setPasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Form state
  const [name, setName] = useState("");
  const [rollNo, setRollNo] = useState("");
  const [department, setDepartment] = useState("CSE");
  const [email, setEmail] = useState("");
  const [workshopId, setWorkshopId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [issuedNotice, setIssuedNotice] = useState("");
  const [selectedPass, setSelectedPass] = useState(null);

  // Filter state
  const [filterWorkshop, setFilterWorkshop] = useState("all");
  const [search, setSearch] = useState("");

  const isWorkshopFull = (w) =>
    Boolean(w && (w.isFull ?? w.issuedCount >= w.capacity));

  const selectedWorkshop = workshops.find((w) => w.id === workshopId) || null;
  const isSelectedWorkshopFull = isWorkshopFull(selectedWorkshop);

  const filteredWorkshop =
    filterWorkshop !== "all"
      ? workshops.find((w) => w.id === filterWorkshop) || null
      : null;
  const isFilteredWorkshopFull = isWorkshopFull(filteredWorkshop);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [ws, ps] = await Promise.all([
        fetchWorkshops(),
        fetchPasses({ workshopId: filterWorkshop, search }),
      ]);
      setWorkshops(ws);
      setPasses(ps);
      setWorkshopId((prev) =>
        prev && ws.some((w) => w.id === prev) ? prev : ws[0]?.id || ""
      );
    } catch (err) {
      setError(
        err?.response?.data?.message ||
          "Could not load passes. Pass issuance requires an online connection."
      );
    } finally {
      setLoading(false);
    }
  }, [filterWorkshop, search]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!workshopId) return;

    if (isSelectedWorkshopFull) {
      setError(
        `Workshop seats are already full for ${selectedWorkshop.name} (${selectedWorkshop.issuedCount}/${selectedWorkshop.capacity} issued).`
      );
      return;
    }

    if (!name.trim() || !rollNo.trim() || !email.trim()) return;

    setSubmitting(true);
    setError("");
    setIssuedNotice("");

    try {
      const res = await issuePass({
        name: name.trim(),
        rollNo: rollNo.trim(),
        department: department.trim(),
        email: email.trim(),
        workshopId,
      });

      setSelectedPass(res.pass);
      if (res.pass) {
        await upsertPassInLocalCache(res.pass).catch(() => {});
        notifyLocalCacheChanged("PASS_ISSUED");
      }
      setIssuedNotice(
        res.alreadyIssued
          ? "Student already had a pass for this workshop — showing existing signed pass."
          : "New Ed25519-signed pass issued and saved to Neon DB!"
      );

      setName("");
      setRollNo("");
      setEmail("");
      await loadData();
    } catch (err) {
      const errData = err?.response?.data;
      const errMsg =
        errData?.message || "Failed to issue pass. Check server connection.";
      if (errData?.code === "WORKSHOP_FULL") {
        await loadData();
      }
      setError(errMsg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="page-grid">
      {!isOnline && (
        <div className="banner-warning">
          You are currently offline. Issuing new passes requires connectivity to the
          signing server (the Gate Check-In page continues working offline).
        </div>
      )}

      <div className="issue-columns">
        {/* Issue Pass Form */}
        <section className="panel">
          <h2>Issue Event Pass</h2>
          <p className="muted-sm">
            Generates an Ed25519-signed QR pass and a unique 8-character fallback code.
          </p>

          <form className="stack-form" onSubmit={handleSubmit}>
            <div className="field">
              <label htmlFor="issue-workshop">Technical Workshop *</label>
              <select
                id="issue-workshop"
                required
                value={workshopId}
                onChange={(e) => {
                  setWorkshopId(e.target.value);
                  setError("");
                  setIssuedNotice("");
                }}
              >
                {workshops.map((w) => {
                  const full = isWorkshopFull(w);
                  return (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.issuedCount}/{w.capacity} issued
                      {full ? " — FULL" : ""})
                    </option>
                  );
                })}
              </select>
            </div>

            {isSelectedWorkshopFull && (
              <div className="inline-error" role="alert">
                <strong>Workshop Seats Full:</strong> All {selectedWorkshop.capacity}{" "}
                seats for <strong>{selectedWorkshop.name}</strong> are already full (
                {selectedWorkshop.issuedCount}/{selectedWorkshop.capacity} passes
                issued). New passes cannot be issued for this workshop.
              </div>
            )}

            <div className="field">
              <label htmlFor="student-name">Student Full Name *</label>
              <input
                id="student-name"
                type="text"
                required
                disabled={isSelectedWorkshopFull}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Riya Banerjee"
              />
            </div>

            <div className="two-col">
              <div className="field">
                <label htmlFor="student-roll">Roll Number *</label>
                <input
                  id="student-roll"
                  type="text"
                  required
                  disabled={isSelectedWorkshopFull}
                  value={rollNo}
                  onChange={(e) => setRollNo(e.target.value)}
                  placeholder="e.g. CS24105"
                />
              </div>
              <div className="field">
                <label htmlFor="student-dept">Department</label>
                <input
                  id="student-dept"
                  type="text"
                  disabled={isSelectedWorkshopFull}
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  placeholder="CSE / ECE / IT"
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="student-email">Email *</label>
              <input
                id="student-email"
                type="email"
                required
                disabled={isSelectedWorkshopFull}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="student@college.edu"
              />
            </div>

            {error && <div className="inline-error">{error}</div>}
            {issuedNotice && <div className="inline-success">{issuedNotice}</div>}

            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || !isOnline || isSelectedWorkshopFull}
            >
              {isSelectedWorkshopFull
                ? "Workshop Seats Full"
                : submitting
                ? "Signing & Issuing Pass..."
                : "Issue Signed QR Pass"}
            </button>
          </form>
        </section>

        {/* Active Pass Card */}
        <section className="panel">
          {selectedPass ? (
            <PassCard pass={selectedPass} onClose={() => setSelectedPass(null)} />
          ) : (
            <div className="verdict-empty">
              <div className="verdict-empty-icon">PASS</div>
              <h3>No Pass Selected</h3>
              <p className="muted-sm">
                Issue a new pass on the left, or click any student in the roster below to
                display their QR code & fallback short code.
              </p>
            </div>
          )}
        </section>
      </div>

      {/* Issued Passes Directory */}
      <section className="panel">
        <div className="table-toolbar">
          <div>
            <div className="table-heading-row">
              <h3>Issued Passes ({passes.length})</h3>
              {isFilteredWorkshopFull && (
                <span className="pill pill-conflict">
                  Seats Full · {filteredWorkshop.issuedCount}/
                  {filteredWorkshop.capacity}
                </span>
              )}
            </div>
            <p className="muted-sm">Click any row to view QR code or copy token for testing.</p>
          </div>
          <div className="toolbar-controls">
            <select
              value={filterWorkshop}
              onChange={(e) => setFilterWorkshop(e.target.value)}
            >
              <option value="all">All Workshops</option>
              {workshops.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                  {isWorkshopFull(w) ? " (Full)" : ""}
                </option>
              ))}
            </select>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, roll no, code..."
            />
            <button type="button" className="btn btn-secondary" onClick={loadData}>
              Refresh
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Student</th>
                <th>Roll No</th>
                <th>Workshop</th>
                <th>Short Code</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {loading && passes.length === 0 ? (
                <tr>
                  <td colSpan="6" className="muted-sm center-cell">
                    Loading passes...
                  </td>
                </tr>
              ) : passes.length === 0 ? (
                <tr>
                  <td colSpan="6" className="muted-sm center-cell">
                    No passes match your filter.
                  </td>
                </tr>
              ) : (
                passes.map((p) => (
                  <tr
                    key={p.id}
                    className={selectedPass?.id === p.id ? "row-selected" : ""}
                    onClick={() => setSelectedPass(p)}
                  >
                    <td>
                      <strong>{p.studentName}</strong>
                    </td>
                    <td>{p.rollNo}</td>
                    <td>{p.workshopName}</td>
                    <td>
                      <code className="code-badge">{formatShortCode(p.code)}</code>
                    </td>
                    <td>
                      {p.usedAt ? (
                        <span className="pill pill-used">
                          Used · {p.usedByGate}
                        </span>
                      ) : (
                        <span className="pill pill-valid">Unused</span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn-link"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPass(p);
                        }}
                      >
                        Show QR
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
