import { Box, Link, Typography } from '@mui/material';
import type { NextPage } from 'next';
import { BackfillEmissions } from '../components/backstop/BackfillEmissions';
import { BackfillLockupEmissions } from '../components/backstop/BackfillLockupEmissions';
import { BackstopTokens } from '../components/backstop/BackstopTokens';
import { ContributorGrants } from '../components/backstop/ContributorGrants';
import { ContributorClaimAndFund } from '../components/backstop/ContributorClaimAndFund';
import { SupplementalContributorGrant } from '../components/backstop/SupplementalContributorGrant';
import { YieldBlentBackstopManager } from '../components/backstop/YieldBlentBackstopManager';
import { Divider } from '../components/common/Divider';
import { Row } from '../components/common/Row';

const BackfillPage: NextPage = () => {
  return (
    <>
      <Row sx={{ margin: '12px', padding: '12px' }}>
        <Typography variant="h1">BLNT Backfill</Typography>
      </Row>
      <Box sx={{ margin: '0 24px 24px' }}>
        <Typography variant="body1" color="text.secondary">
          BLNT Backfill emissions distribute 74 million{' '}
          <Link
            href="https://stellar.expert/explorer/public/asset/BLNT-GAP2ACGH3O6TRFAERGM4USJ6XWU3U2BFIK224JPV6NI3CUNEEEGTBTFB"
            target="_blank"
            rel="noreferrer"
          >
            BLNT
          </Link>{' '}
          to pre-incident BLND:USDC Comet V1 LP holders in proportion to their attributed LP shares.
          Allocations vest linearly over 180 days, can be claimed incrementally, and remain
          claimable after vesting ends. The BLNT Backfill is independent of any official Blend
          remediation and does not impact eligibility.
        </Typography>
      </Box>
      <Divider />
      <Box sx={{ margin: '0px 12px' }}>
        <BackfillEmissions />
      </Box>
      <BackfillLockupEmissions />
      <Divider />
      <Box sx={{ margin: '0px 12px' }}>
        <BackstopTokens />
      </Box>
      <ContributorGrants />
      <SupplementalContributorGrant />
      <ContributorClaimAndFund />
      <YieldBlentBackstopManager />
    </>
  );
};

export default BackfillPage;
