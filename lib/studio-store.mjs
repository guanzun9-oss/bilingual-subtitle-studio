// Explicitly saved local projects live separately from the rotating autosave list.
export async function localRecord(store, action, key, data) {
  const db = await new Promise((resolve,reject)=>{
    const request = indexedDB.open("cuewise-workspace",1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("projects");
      request.result.createObjectStore("memory");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve,reject)=>{
      const tx = db.transaction(store, ["get","list"].includes(action)?"readonly":"readwrite");
      const target = tx.objectStore(store);
      const request = action==="list" ? target.getAllKeys() : action==="get" ? target.get(key)
        : action==="put" ? target.put(data,key) : target.delete(key);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
