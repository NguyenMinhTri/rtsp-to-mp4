export const config = { maxDuration: 10 }; // nhỏ thôi

export default function handler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`
    <h1>RTSP → MP4 (Vercel)</h1>
    <p>Dùng endpoint: <code>/api/video?tagid=...</code></p>
    <p>Ví dụ: <code>/api/video?tagid=rtsp%3a%2f%2fuser%3apass%40ip%2fstream&sec=20</code></p>
    <p>Hoặc dùng schema cũ của bạn (question/equal/ampersand).</p>
  `);
}