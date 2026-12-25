import React from 'react';
import { FormHelperText, HelperText, HelperTextItem } from '@patternfly/react-core';
import { isValidProxy } from '~/app/utils/proxy';

/** Shown under a proxy field while its address cannot be used */
export const ProxyAddressError: React.FC<{ address?: string }> = ({ address }) =>
  isValidProxy(address) ? null : (
    <FormHelperText>
      <HelperText>
        <HelperTextItem variant="error">
          The proxy address is not valid. Enter a URL such as http://proxy:8080
        </HelperTextItem>
      </HelperText>
    </FormHelperText>
  );
