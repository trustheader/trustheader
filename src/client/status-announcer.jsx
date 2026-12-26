import { createContext, useCallback, useContext, useState } from "react";

const AnnouncementContext = createContext(/** @type {(message: string) => void} */ (() => {}));

export function StatusAnnouncerProvider({ children }) {
  const [announcement, setAnnouncement] = useState({ message: "", sequence: 0 });
  const announce = useCallback((message) => {
    setAnnouncement((previous) => ({ message, sequence: previous.sequence + 1 }));
  }, []);
  return (
    <AnnouncementContext.Provider value={announce}>
      <p aria-atomic="true" aria-live="polite" className="sr-only" role="status">
        {/* Replace the content, not the live region, when the same action repeats. */}
        <span key={announcement.sequence}>{announcement.message}</span>
      </p>
      {children}
    </AnnouncementContext.Provider>
  );
}

export function useStatusAnnouncement() {
  return useContext(AnnouncementContext);
}
