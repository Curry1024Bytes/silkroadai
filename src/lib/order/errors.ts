export class OrderError extends Error {
    constructor(
        public code: string,
        message: string,
        public statusCode = 400,
        public data?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'OrderError';
    }
}
