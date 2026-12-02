export function GET() {
  // Buyersite previews remain private until a separate publishing workflow approves them.
  return new Response('User-agent: *\nDisallow: /\n', {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
