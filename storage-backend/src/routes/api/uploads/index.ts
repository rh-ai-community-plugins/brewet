import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { cancelUpload, isUploadId } from '../../../utils/cancellableUploads';

const OUTCOME_TIMEOUT_MS = 10_000;

export default async (fastify: FastifyInstance): Promise<void> => {
  // Cancel an upload and tell whether its file was stored before that
  fastify.delete('/:uploadId', async (req: FastifyRequest, reply: FastifyReply) => {
    const { uploadId } = req.params as { uploadId: string };
    if (!isUploadId(uploadId)) {
      return reply.code(400).send({ error: 'Bad Request', message: 'The upload ID is not valid' });
    }
    return { stored: await cancelUpload(uploadId, OUTCOME_TIMEOUT_MS) };
  });
};
