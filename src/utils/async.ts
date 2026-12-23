export async function mapWithConcurrency<T>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<void>,
): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
            const index = next;
            next++;
            if (index >= items.length) {
                return;
            }
            await fn(items[index]!);
        }
    });
    await Promise.all(workers);
}
