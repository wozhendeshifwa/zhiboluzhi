import net from "node:net";

export async function startWorkerControlServer({
  pipePath,
  token,
  getState,
  onReload,
  onStop
}) {
  let closedResolve;
  const closed = new Promise(resolve => {
    closedResolve = resolve;
  });
  const server = net.createServer(socket => {
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      let message;
      try {
        message = JSON.parse(buffer.slice(0, newline));
      } catch {
        socket.end(
          `${JSON.stringify({ ok: false, error: "invalid control message" })}\n`
        );
        return;
      }
      if (message.token !== token) {
        socket.end(
          `${JSON.stringify({ ok: false, error: "control token invalid" })}\n`
        );
        return;
      }
      if (message.command === "status") {
        socket.end(`${JSON.stringify({ ok: true, state: getState() })}\n`);
        return;
      }
      if (message.command === "reload") {
        onReload()
          .then(targets => {
            socket.end(`${JSON.stringify({ ok: true, targets })}\n`);
          })
          .catch(error => {
            socket.end(
              `${JSON.stringify({ ok: false, error: error.message })}\n`
            );
          });
        return;
      }
      if (message.command === "stop") {
        onStop()
          .then(state => {
            socket.end(`${JSON.stringify({ ok: true, state })}\n`);
            server.close(() => closedResolve());
          })
          .catch(error => {
            socket.end(
              `${JSON.stringify({ ok: false, error: error.message })}\n`
            );
            server.close(() => closedResolve());
          });
        return;
      }
      socket.end(`${JSON.stringify({ ok: false, error: "unknown command" })}\n`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipePath, resolve);
  });

  return {
    closed,
    async close() {
      await new Promise(resolve => server.close(resolve));
      closedResolve();
    }
  };
}
