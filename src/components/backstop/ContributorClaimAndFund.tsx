import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import { Box, SxProps, Theme, Typography, useTheme } from '@mui/material';
import { rpc } from '@stellar/stellar-sdk';
import { useSettings, ViewType } from '../../contexts';
import { useWallet } from '../../contexts/wallet';
import {
  useContributorGrant,
  useHorizonAccount,
  useSimulateOperation,
  useSupplementalBackfillFunding,
} from '../../hooks/api';
import {
  BLNT_SUPPLEMENTAL_BACKFILL_ID,
  buildApproveBackfillFundingOperation,
  buildClaimAndFundOperation,
} from '../../utils/blnt_backfill';
import { toBalance } from '../../utils/formatter';
import { requiresTrustline } from '../../utils/horizon';
import { BLNT_ASSET } from '../../utils/token_display';
import { CustomButton } from '../common/CustomButton';
import { Divider } from '../common/Divider';
import { FlameIcon } from '../common/FlameIcon';
import { Icon } from '../common/Icon';
import { Row } from '../common/Row';
import { StackedText } from '../common/StackedText';
import { TooltipText } from '../common/TooltipText';

const BLNT_DECIMALS = 7;
const ALLOWANCE_LEDGER_DURATION = 2_000_000;

/** Render the atomic contributor-claim funding route only for the immutable owner. */
export const ContributorClaimAndFund: React.FC = () => {
  const theme = useTheme();
  const { viewType } = useSettings();
  const {
    connected,
    walletAddress,
    contributorClaimAndFund,
    backfillFundingApprove,
    createTrustlines,
    restore,
  } = useWallet();
  const { data: account, refetch: refetchAccount } = useHorizonAccount();
  const { data: funding, refetch: refetchFunding } = useSupplementalBackfillFunding();
  const { data: grant, refetch: refetchGrant } = useContributorGrant();

  const isOwner = funding !== undefined && funding.owner === walletAddress;
  const claimable = grant?.claimable;
  const hasClaimable = claimable !== undefined && claimable > BigInt(0);
  const sourceClaimable = claimable ?? BigInt(0);
  const v1ManagerAmount = sourceClaimable / BigInt(3);
  const v1PostManager = sourceClaimable - v1ManagerAmount;
  const v1LockupAmount = funding?.v1ClaimsClosed
    ? BigInt(0)
    : funding === undefined || funding.v1FundingGap > v1PostManager
    ? v1PostManager
    : funding.v1FundingGap;
  const v1RequiredAllowance = v1ManagerAmount + v1LockupAmount;
  const sourceRemainder = sourceClaimable - v1RequiredAllowance;
  const v2RequiredAllowance = funding?.claimsClosed
    ? BigInt(0)
    : funding === undefined || funding.fundingGap > sourceRemainder
    ? sourceRemainder
    : funding.fundingGap;
  const needsV1Approval = funding !== undefined && funding.v1Allowance < v1RequiredAllowance;
  const needsV2Approval = funding !== undefined && funding.v2Allowance < v2RequiredAllowance;
  const needsApproval = needsV1Approval || needsV2Approval;
  const remainingGrant = grant == null ? BigInt(0) : grant.unclaimed;
  const remainingV2Funding =
    funding === undefined || funding.outstanding <= funding.custody
      ? BigInt(0)
      : funding.outstanding - funding.custody;
  const approvalBackfillId = needsV1Approval
    ? funding?.v1Backfill ?? ''
    : BLNT_SUPPLEMENTAL_BACKFILL_ID;
  const approvalAmount = needsV1Approval ? remainingGrant : remainingV2Funding;
  const approvalExpirationLedger =
    funding === undefined ? 0 : funding.latestLedger + ALLOWANCE_LEDGER_DURATION;
  const requiresBlntTrustline = account !== undefined && requiresTrustline(account, BLNT_ASSET);
  const showTrustlineAction = hasClaimable && requiresBlntTrustline;
  const actionOperation =
    BLNT_SUPPLEMENTAL_BACKFILL_ID === '' || !isOwner || funding === undefined
      ? ''
      : needsApproval
      ? buildApproveBackfillFundingOperation(
          funding.blnt,
          funding.owner,
          approvalBackfillId,
          approvalAmount,
          approvalExpirationLedger
        ).toXdr('base64')
      : buildClaimAndFundOperation(BLNT_SUPPLEMENTAL_BACKFILL_ID).toXdr('base64');
  const { data: actionSimulation, refetch: refetchActionSimulation } = useSimulateOperation(
    actionOperation,
    actionOperation !== '' &&
      (needsApproval || hasClaimable) &&
      account !== undefined &&
      !requiresBlntTrustline
  );
  const isRestore = actionSimulation !== undefined && rpc.Api.isSimulationRestore(actionSimulation);

  if (!connected || !isOwner || grant === undefined || grant === null) return null;

  const formatAmount = (amount: bigint | undefined) =>
    amount === undefined ? '-- BLNT' : `${toBalance(amount, BLNT_DECIMALS)} BLNT`;
  const actionButtonTitle = needsV1Approval
    ? 'Approve V1 Funding'
    : needsV2Approval
    ? 'Approve V2 Funding'
    : 'Claim Grant and Fund';
  const actionButtonText = showTrustlineAction
    ? 'Add BLNT Trustline'
    : needsApproval
    ? formatAmount(approvalAmount)
    : formatAmount(claimable);

  async function handleClaim() {
    if (isRestore) {
      await restore(actionSimulation);
      await refetchGrant();
      await refetchFunding();
      await refetchActionSimulation();
    } else if (!hasClaimable) {
      return;
    } else if (requiresBlntTrustline) {
      await createTrustlines([BLNT_ASSET]);
      await refetchAccount();
      await refetchActionSimulation();
    } else if (needsApproval && funding !== undefined) {
      await backfillFundingApprove(
        funding.blnt,
        approvalBackfillId,
        approvalAmount,
        approvalExpirationLedger,
        false
      );
      await refetchFunding();
      await refetchActionSimulation();
    } else {
      await contributorClaimAndFund(false);
      await refetchGrant();
      await refetchFunding();
    }
  }

  const isRegularViewType = viewType === ViewType.REGULAR;
  const rowSX: SxProps<Theme> = isRegularViewType
    ? { padding: '0px 12px' }
    : {
        display: 'flex',
        flexDirection: 'column',
        padding: '0px 12px',
        gap: '12px',
        alignItems: 'center',
      };

  return (
    <>
      <Divider />
      <Box sx={{ margin: '0px 12px' }}>
        <Row>
          <Box sx={{ paddingLeft: '6px' }}>
            <Typography variant="h2" sx={{ padding: '6px' }}>
              Contributor claim and fund
            </Typography>
          </Box>
        </Row>
        <Row sx={rowSX}>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: isRegularViewType ? '130px auto' : 'auto auto',
              columnGap: isRegularViewType ? '50px' : '18px',
              rowGap: '6px',
              alignItems: 'center',
              width: isRegularViewType ? '50%' : '100%',
            }}
          >
            <TooltipText
              tooltip="Your total contributor grant allocation claimed through the supplemental backfill funding route."
              width="auto"
              sx={{ justifyContent: 'flex-start', whiteSpace: 'nowrap' }}
            >
              Total allocation
            </TooltipText>
            <Typography variant="h2">{formatAmount(grant.totalAllocation)}</Typography>
            <TooltipText
              tooltip="The portion vested under the original contributor-grant schedule."
              width="auto"
              sx={{ justifyContent: 'flex-start', whiteSpace: 'nowrap' }}
            >
              Vested allocation
            </TooltipText>
            <Typography variant="h2">{formatAmount(grant.vestedAllocation)}</Typography>
          </Box>
          <Box sx={{ width: isRegularViewType ? '45%' : '100%', display: 'flex' }}>
            <Box sx={{ width: '100%', display: 'flex' }}>
              <CustomButton
                sx={{
                  width: '100%',
                  padding: '12px',
                  color: theme.palette.text.primary,
                  backgroundColor: theme.palette.background.paper,
                  '&:hover': {
                    color: showTrustlineAction
                      ? theme.palette.warning.main
                      : theme.palette.primary.main,
                  },
                }}
                onClick={handleClaim}
              >
                <Box sx={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center' }}>
                  {showTrustlineAction ? (
                    <Box
                      sx={{
                        borderRadius: '50%',
                        backgroundColor: theme.palette.warning.opaque,
                        width: '32px',
                        height: '32px',
                        margin: '6px',
                        display: 'flex',
                        justifyContent: 'center',
                        alignItems: 'center',
                      }}
                    >
                      <Icon
                        alt="BLNT Token Icon"
                        src="/icons/tokens/blnt.png"
                        height="24px"
                        width="24px"
                      />
                    </Box>
                  ) : (
                    <FlameIcon />
                  )}
                  <StackedText
                    title={actionButtonTitle}
                    titleColor="inherit"
                    text={actionButtonText}
                    textColor="inherit"
                    type="large"
                  />
                </Box>
                <ArrowForwardIcon fontSize="inherit" />
              </CustomButton>
            </Box>
          </Box>
        </Row>
      </Box>
    </>
  );
};
