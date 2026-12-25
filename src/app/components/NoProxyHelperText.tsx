import React from 'react';
import { FormHelperText, HelperText, HelperTextItem } from '@patternfly/react-core';

export const NoProxyHelperText: React.FC = () => (
  <FormHelperText>
    <HelperText>
      <HelperTextItem>
        Hosts, domains, and IP ranges to reach without the proxy, separated by commas. Services
        inside the cluster are always reached directly.
      </HelperTextItem>
    </HelperText>
  </FormHelperText>
);
