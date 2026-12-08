/** The Sites Segment transport handed to the browser: public write key and optional first-party proxy host (not secrets). Unset means no-op. */
export function sitesSegmentPublicConfig(): { segmentWriteKey: string; segmentApiHost: string } {
  return {
    segmentWriteKey: process.env.SEGMENT_WRITE_KEY || process.env.VITE_SEGMENT_WRITE_KEY || "",
    segmentApiHost: process.env.SEGMENT_API_HOST || process.env.VITE_SEGMENT_API_HOST || "",
  };
}
