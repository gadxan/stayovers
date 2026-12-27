// Shows phone alerts for new online bookings. It keeps no copy of the app or its data.
self.addEventListener("push", e => {
  let m = {}; try { m = e.data.json(); } catch (x){ /* show the plain alert below */ }
  e.waitUntil(self.registration.showNotification(m.title || "Stayover", {body: m.body || "Open Stayover to see what’s new.", icon: "/icons/app-192.png", data: "/#bookings"}));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({type: "window", includeUncontrolled: true})).find(c => !new URL(c.url).pathname.startsWith("/book"));
    return open ? open.focus() : self.clients.openWindow(e.notification.data);
  })());
});
