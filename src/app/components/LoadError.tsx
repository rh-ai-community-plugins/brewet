import React from 'react';
import { Alert, AlertActionLink } from '@patternfly/react-core';

interface LoadErrorProps {
  title: string;
  message?: string;
  onRetry: () => void;
}

/** Shown in place of a form whose current values could not be read */
export const LoadError: React.FC<LoadErrorProps> = ({ title, message, onRetry }) => (
  <Alert
    variant="danger"
    isInline
    title={title}
    actionLinks={<AlertActionLink onClick={onRetry}>Retry</AlertActionLink>}
  >
    {message}
  </Alert>
);
